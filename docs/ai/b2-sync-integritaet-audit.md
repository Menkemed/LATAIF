# B2: Allgemeine Sync-Datenintegrität (Audit, kein Fix)

Stand: 09.12.2026. Branch `fix/product-edit-input-loss`. Liegt auf B1 (`7de8073f`), B1.2 (`edf761cd`), B1.3 (`c7feef82`) und pp12 (`cae1e322`). Version 0.8.130.

Ergebnis dieses Schritts: Findings und ein Architekturvorschlag. **Kein Produktivcode geändert.** Die Umsetzung folgt erst nach Review-Freigabe.

Nachweise: `test/b2-sync/sync-integrity-audit.test.ts`, 22/0.
- Isolierte sql.js-Datenbank.
- Echter Anwendepfad `applySyncChange` → `applyUpsert`.
- Echter Revisions-Trigger, wörtlich aus `database.ts`.
- Echte Schnappschussregel von `trackChange`.
- Code-Belege als Pins.

Prüfungen mit „BEFUND“ sind grün, **solange der Fehler besteht**. Der Fix kehrt sie bewusst um.

## 1. Der Sync-Vertrag, wie er im Code steht

| Baustein | Code | Verhalten |
|---|---|---|
| Lokale Änderung | `trackChange` (`sync-service.ts`) | Nach dem Schreiben liest es die **ganze Zeile** frisch per `SELECT *` und legt sie als Schnappschuss in `sync_changelog` (AUTOINCREMENT, `synced=0`). Der Eintrag trägt keine Änderungskennung, keine Herkunft und keine Basisfassung. Der Schreibvorgang und der Changelog-Eintrag sind zwei Anweisungen. Ein Fehler dabei zählt `trackFailures`; das prüft nur, wer `watchSyncTracks` nutzt (36 Stellen). |
| Push | `pushChanges` | Höchstens **100** Einträge je Lauf (`LIMIT 100`), dazu die Größenplanung (`push-batch.ts`, zu groß → `synced=2`, nie gesendet). Geht die Antwort verloren, wird erneut gesendet; der Server hat den Eintrag dann zweimal (im Code anerkannt). |
| Server-Ingress | `apply_legacy_push_batch` (`routes.rs`) | Vertragsprüfung, danach `INSERT INTO sync_changelog (… data, user_id, created_at)`. Keine Herkunft (Installation), keine Fassung, keine Kennung. Die Spalten `record_revision`, `operation_id` und `protocol_version` gibt es schon (Migration), der Legacy-Push befüllt sie nicht. |
| Pull | `sync_pull_read` | `WHERE id > since ORDER BY id LIMIT 1000`. Liefert **alle** Einträge, auch die eigenen. Gesperrte und ungültige Zeilen werden serverseitig in Quarantäne gelegt. |
| Stand | `cursor-store.ts` | `sync_cursor` liegt in der Business-DB, gebunden an den Server-Fingerprint, nie rückwärts. Er wird in derselben Transaktion wie das Anwenden geschrieben. Liegt der Server hinter dem Stand, hält `SERVER_LOG_BEHIND` an. Ein Erstkontakt ohne Stand gilt nur dann als eigener Anfang, wenn er per Inhalt belegt ist (`provenOwnPrefix`); sonst gilt `recovery-required`. |
| Anwenden | `applySyncChange` → `applyUpsert` | Schema-Allowlist, Felder, Operation, Größe; Quarantäne bei Vergiftung oder UNIQUE-Konflikt. Danach gilt: **Gibt es die Zeile, wird überschrieben**, ohne Vergleich von Fassung, Zeit oder Herkunft. Ausnahmen: der R6D-Echoschutz (alle Werte gleich → kein UPDATE), A2 (das Embedding ist lokal) und `pulled-record-images` (`products.images` bei Galerie-Artikeln). |
| Atomik | `durable-cursor.ts` | Ein Stapel wird in einer Transaktion angewendet, dann dauerhaft gespeichert, erst danach rückt der Stand vor. Ein Abbruch rollt zurück; danach wird der Stapel erneut geholt. |
| Ablauf | `syncNow` | Läuft in `runExclusive`: erst Push, dann Pull. Der Pull wartet auf `fetch` und `prepareRecordImages`. Lokale Masken-Schreibvorgänge (`shared-write` → `adapters.local()`) laufen **nicht** im exklusiven Platz. |
| Fassung | Trigger `trg_<tabelle>_revision` | `WHEN NEW.revision = OLD.revision → +1`. Ein Schreibweg, der die Fassung selbst setzt, wird nicht gezählt. Genau das tut der Sync-Anwendepfad, denn der Schnappschuss trägt `revision`. |

**Wer schreibt in den Server-Log?**
- Heute nur der Primary selbst (`self-desktop`).
- Dazu alte Rechner mit eigener Datenbank (PC2 0.8.101, zurzeit aus).
- Der zentrale PC2 und das Handy schreiben über Befehle in die Häuser des Primary. Ihre Wirkung erreicht den Log über `trackChange` des Primary.

**Der Primary spielt deshalb vor allem seine eigenen Echos ein.**

## 2. Bestätigte Findings

### F-B2-1: Ein eigenes älteres Echo überschreibt einen neueren lokalen Stand (kritisch)

**Ursache:**
- Der Pull liefert die eigenen Einträge zurück.
- `applyUpsert` überschreibt ohne Vergleich.
- Liegt beim Pull ein **neuerer, noch nicht geschobener** lokaler Stand vor, setzt das Echo ihn zurück.

**Erreichbar über drei Wege:**
- (a) Rückstand über 100 Einträge. Beispiele: Sammelaktionen, Start mit Rückstand, ein Server, der zeitweise nicht läuft. Der Lauf schiebt 100 und holt danach alle Echos, auch für Datensätze, deren neuerer Eintrag noch im Ausgangskorb liegt.
- (b) Wettlauf: Eine Masken-Speicherung am Primary landet zwischen Push und Anwenden, weil sie nicht im exklusiven Platz läuft und der Pull dazwischen wartet.
- (c) `synced=2`: zu groß, nie gesendet. Ein früheres Echo desselben Datensatzes setzt den lokalen Stand dauerhaft zurück.

**Dauerhaft (S1b):** Ein späterer, ordentlich getrackter Schreibvorgang schreibt die zurückgesetzte Zeile als Schnappschuss. Beispiele: KI-Beschreibung, Notiz, `trackProductRow`. Dieser Eintrag folgt im Log **nach** dem richtigen Eintrag, und der alte Wert gewinnt endgültig. Genau diese Kette ist Ursache B der Altfoto-Umstellung; dort wurde sie durch spätere Schreibvorgänge an `image_description` dauerhaft.

**Betroffen:** jede aktualisierbare Sync-Tabelle (44 von 60 tragen `update`). Mit Geschäftsgewicht:
- `stock_lots` (`qty_remaining`: Bestand erscheint wieder);
- `products` (Preis, Status, Menge);
- `invoices` und `payments` (Status, Beträge);
- `customers` und `suppliers` (VAT-Identität, Kontakt);
- `purchases`, `orders`, `consignments`, `repairs`.

`ledger_entries`, `gold_movements` und `bulk_lot_movements` sind reine Einfügetabellen (`insert`); im Code wird nirgends `UPDATE` oder `DELETE` auf `ledger_entries` ausgeführt. Ein Echo ist dort wirkungslos; **das Hauptbuch selbst ist nicht betroffen.** Belege, die es aus zurückgesetzten Zeilen ableitet, können es jedoch sein.

**Reproduktion:** S1, S1b, S3, S5 (Artikelpreis 5400 → 5200).

**Risiko:** stille, dauerhafte Rücksetzung echter Eingaben, ohne Fehlermeldung.

### F-B2-2: Die Fassung läuft rückwärts (hoch)

**Ursache:** Der Schnappschuss trägt `revision`. Das UPDATE des Anwendepfads setzt sie, und der Trigger zählt nicht, weil `NEW.revision ≠ OLD.revision`. Nach F-B2-1 steht die Fassung also **niedriger**.

**Folge:** `assertRevision` (`now !== expected`) lässt einen Fernauftrag durch, der eine dazwischenliegende Änderung nie gesehen hat (ABA). Zudem meldet die offene Maske am Primary ein „changed elsewhere“ mit einem **älteren** Wert (B1.2/B1.3-Rückfrage, B1-Konfliktliste), obwohl niemand etwas geändert hat.

**Reproduktion:** S1 (Fassung 3 → 2), S7.

### F-B2-3: Ein veralteter fremder Vollschnappschuss überschreibt alle neueren Felder (hoch; **Korrektur B2.2:** seit v0.8.59 schreibt nur der Primary selbst in den Log, neu erreichbar nur über historische Einträge, s. 7.1)

**Ursache:** Ein Rechner mit eigener Datenbank schiebt die **ganze** Zeile seines Stands. Sie gewinnt, auch für Felder, die er gar nicht geändert hat; die Fassung sinkt. Liefern zwei Alt-Geräte außer der Reihe, gewinnt der zuletzt geloggte Eintrag, nicht der neuere (S4).

**Erreichbar:** über PC2 0.8.101 (zurzeit aus) und jede Installation mit Alt-Clients, zum Beispiel beim Kollegen. Mit dem zentralen PC2 und den Befehlen am Primary nicht.

**Reproduktion:** S2b, S4.

### F-B2-4: 22 aktualisierbare Tabellen haben keine Fassung (Grundlage)

**Betroffen:** `products`, `payments`, `invoice_lines`, `purchase_lines`, `purchase_payments`, `order_lines`, `order_payments`, `repair_lines`, `agents`, `partners`, `employees`, `credit_notes`, `customer_credits`, `supplier_credits` und weitere (S5 zählt sie).

**Folge:** Für sie gibt es heute kein Merkmal, mit dem sich „älter“ von „neuer“ unterscheiden ließe. Bei Artikeln dient `updated_at` als Standprüfung für PC2; das ist eine Uhrzeit, kein Zähler.

### F-B2-5: Ein Schreibvorgang ohne Changelog-Eintrag ist ungeschützt (mittel)

**Ursache:** Schreiben und `trackChange` sind getrennt. Der Fehler zählt nur, wo `watchSyncTracks` prüft. Daneben gibt es bewusst nicht getrackte Schreibvorgänge:
- `days_in_stock` (Automatik);
- Datenkorrekturen in `database.ts` beim Start.

**Folge:** Jedes Echo und jeder Neuaufbau ab einem älteren Stand stellt den vorherigen Wert wieder her. Für die abgeleitete Lagerdauer ist das harmlos; für Datenkorrekturen hält es nur, weil sie bei jedem Start erneut laufen. Das ist der Mechanismus von Ursache A und B der Altfoto-Umstellung (ungetracktes Leeren).

### Geprüft, ohne neuen Befund

- **Derselbe Eintrag mehrfach (S3):** auf gleichem Stand ohne Wirkung und ohne Fassungserhöhung (R6D). Die Gefahr entsteht nur zusammen mit F-B2-1.
- **Abgebrochener Push:** Doppelte Einträge kommen in der Reihenfolge des Ausgangskorbs an. Ohne neuere lokale Änderung ist das harmlos, sonst gilt F-B2-1.
- **Abgebrochener Pull und Neustart:** atomar, der Stand rückt nur nach dauerhaftem Speichern vor (bestehende Gates m6b2de4, SYNC-SAFETY-A1).
- **Wiederherstellung einer älteren Sicherung (S6):**
  - Der Stand liegt in der wiederhergestellten DB. Der Pull spielt die eigenen späteren Einträge erneut ein und **holt so die Arbeit nach der Sicherung zurück**. Eigene Echos werden für die Recovery gebraucht.
  - Liegt der Server hinter dem Stand, hält `SERVER_LOG_BEHIND` an.
  - Lücke: Ohne Stand und mit fremdem Anfang gilt `recovery-required`; das ist gewollt und fail-closed.
- **Nummernvergabe:** `document_sequences` wird nicht synchronisiert; die Nummer vergibt der Primary. Doppelte Nummern von Alt-Rechnern landen als `SYNC_UNIQUE_CONFLICT` in der Quarantäne statt den Stapel zu blockieren.
- **Media und Galerie:** `media_*` wird nicht synchronisiert. `products.images` ist durch `pulled-record-images` geschützt; das Embedding ist lokal (A2). Die übrigen Artikelspalten unterliegen F-B2-1.
- **VAT:**
  - Die VAT-Identität von Kunde und Lieferant und die Steuerfelder der Rechnung liegen in Tabellen mit Fassung. Eine Rücksetzung unterliegt F-B2-1/F-B2-2.
  - Die Sperre `assertCustomerVatIdentityUnchanged` wirkt nur in den Befehlen, nicht beim Anwenden.
  - Eine endgültige Rechnung ist durch ihre Felder eingefroren, nicht gegen ein Echo.
- **B1-Pfad (ProductDetail) nach Konfliktbestätigung:** nicht betroffen von der in B1.3 behobenen Lücke.
  - Am Primary gibt es keinen awaiteten Dialog. Der Zweitklick speichert den gerebasten Formularstand, und `editProductTextDurably` startet ohne Wartepunkt.
  - Eine neue Änderung desselben Feldes zwischen den Klicks setzt den Zweitklick erneut (`zweiterKlick = true`, Basis nachgeführt).
  - Am PC2 prüft der Primary `expectedUpdatedAt`.
  - Grenze: Diese Standprüfung ist eine Uhrzeit (F-B2-4); nach F-B2-1 kann `updated_at` rückwärts stehen.
- **Offene Masken:** B1.2/B1.3 schützen die Eingaben gegen ein Neuladen. Gegen F-B2-1/F-B2-2 helfen sie nicht: Ein Echo erscheint als „woanders geändert“ mit einem älteren Wert.

## 3. Architekturentscheidung (Vorschlag zur Freigabe)

**Grundsatz:** Ein Eintrag wird angewendet, wenn er **neuer** ist als der lokale Stand des Datensatzes. Das entscheidet ein Zähler des Datensatzes, keine Herkunft und keine Uhrzeit. Die Herkunft dient nur dazu, einen bereits dauerhaft enthaltenen eigenen Eintrag ohne Lärm zu überspringen.

**Antworten auf die Fragen:**

- **Wann dürfen eigene Echos ignoriert werden?** Wenn sie nachweislich schon in **dieser** Datenbank stehen. Das gilt, wenn ihre lokale Laufnummer ≤ der Hochwassermarke des Ausgangskorbs dieser DB ist (`sqlite_sequence` von `sync_changelog`, AUTOINCREMENT, übersteht die Aufräumung) **und** der Eintrag von dieser Installation stammt.
- **Wann werden sie gebraucht?** Nach dem Wiederherstellen einer älteren Sicherung. Dann ist die Hochwassermarke der wiederhergestellten DB kleiner, der Eintrag wird angewendet (S6). Pauschales Filtern nach Herkunft verlöre diese Arbeit (S6, Gegenprobe).
- **Wie wird festgestellt, dass eine Änderung dauerhaft angewendet ist?**
  - Für eigene Einträge: über die Hochwassermarke im selben Datei-Schnappschuss wie die Daten.
  - Für alle: über die Fassung des Datensatzes (lokal ≥ eingehend → nicht neuer).
- **Wie werden neuere lokale Stände geschützt?** Durch eine Fassungsregel in `applyUpsert`:
  - Eingehend **>** lokal → anwenden.
  - Gleich und inhaltsgleich → nichts tun (R6D).
  - Gleich, aber anders, oder kleiner → **nicht anwenden**. Ist es ein eigener Eintrag, wird er still übersprungen. Ist er fremd, kommt er als `SYNC_STALE_CONFLICT` in die bestehende Quarantäne (sichtbar, nie still verloren).
  - Die Fassung läuft damit nie mehr rückwärts (F-B2-2).
- **Wie bleiben legitime fremde Änderungen erhalten?** Sie bauen auf der Fassung auf, die sie gesehen haben, und sind damit neuer (S2). Eine echte gleichzeitige Änderung (gleiche Fassung) wird als Konflikt sichtbar statt still entschieden.
- **Wiederverwendbare Mechanismen:**
  - die Revisions-Trigger;
  - die Server-Spalten `record_revision` und `operation_id`;
  - die Quarantäne (Client und Server, gleiche Codes);
  - R6D `sameSqlValue`;
  - A2 `inboundPayload`;
  - `pulled-record-images`;
  - `sync_cursor` und `durable-cursor`;
  - `ownPushedCounts`/`provenOwnPrefix` (Inhaltsbeleg für Alt-Einträge ohne Kennung).

  Das inaktive V2-Protokoll (`cas_engine`) bleibt Ziel für später, **keine** neue Parallelarchitektur jetzt.
- **Gibt es eine autoritative Fassung oder Änderungskennung?**
  - Die Fassung gibt es in 23 Tabellen. 22 aktualisierbare Tabellen haben keine (F-B2-4). Für sie ist die Fassung nachzurüsten: gleiche Spalte, gleicher Trigger, Alt-Zeilen = 1.
  - Eine Änderungskennung gibt es im Server-Schema, befüllt wird sie nicht.

**Umsetzungsschritte (je eigener Commit, je mit Negativkontrolle):**
1. **Fassungsregel in `applyUpsert`** für Tabellen mit Fassung: nie rückwärts, älter oder gleich-anders nicht anwenden, Konflikt in die Quarantäne. Die Tests S1/S1b/S2b/S3/S4/S7 kehren sich um, S2 und S6 bleiben grün. Neu: Recovery-Replay nach dem Wiederherstellen, Alt-Einträge ohne Fassung.
2. **Herkunft und Laufnummer im Push:** `operation_id = <install-public-id>:<changelog-id>`, `record_revision` aus dem Schnappschuss. Der Server speichert und liefert beides. Der Client überspringt eigene Einträge ≤ Hochwassermarke. Tests: Echo, Recovery, Alt-Server ohne Spalte (gemischter Stand), doppelter Push.
3. **Fassung für die 22 Tabellen ohne Fassung:** Migration, Manifest (`allowed_fields`), Rust-Drift-Gate, Trigger. Artikel zuerst; die PC2-Standprüfung von `updated_at` auf die Fassung umstellen.
4. **Wettlauf schließen:** Lokale Masken-Schreibvorgänge am Primary laufen im exklusiven Platz (`shared-write`). Nach Schritt 1 ist das nur noch Absicherung.
5. **Ungetrackte Schreibvorgänge:** Inventar plus `watchSyncTracks` für alle Häuser. Datenkorrekturen beim Start mit Changelog oder als lokal-only kennzeichnen.

**Auswirkungen:**
- **Recovery** bleibt erhalten (S6). `recovery-required` und `SERVER_LOG_BEHIND` bleiben unverändert.
- **Verträge:** Fassungsprüfung der Befehle unverändert; ab Schritt 1 ist sie verlässlich, weil die Fassung nicht mehr sinkt. Hauptbuch, Nummern, VAT-Sperren, Bestand und Zahlung bleiben unverändert und werden durch Schritt 1 gegen Rücksetzung geschützt.
- **Alt-Rechner (0.8.101):** Ihre veralteten Schnappschüsse kommen als Konflikt in die Quarantäne statt zu überschreiben. Das ist eine bewusste Verhaltensänderung und gehört vor das PC2-Update in die Release-Notiz.

## 4. Grenzen dieses Audits

- Die Reproduktionen laufen auf dem echten Anwendepfad in einer isolierten DB, nicht als Zwei-App-Lauf. Die Erreichbarkeit im Gesamtablauf ist durch Code-Pins belegt (Limit 100, Wartepunkte, nicht exklusive lokale Schreibvorgänge, Pull ohne Herkunft) und durch den Produktionsvorfall der Altfoto-Umstellung (Ursache B). Ein Zwei-App-Lauf des Wettlaufs gehört zu Schritt 1.
- Die 22 Tabellen ohne Fassung sind gezählt. Nicht jede ist einzeln auf ihre Schreibwege geprüft.
- PC2 bleibt aus. Es gab keinen Produktionseingriff.

## 5. B2.1: Vorprüfung des Revisionsvertrags, Architekturkonflikt (STOPP vor der Implementierung)

Am Code bestätigt; Nachweise RV1–RV4 in `sync-integrity-audit.test.ts`, 28/0.

| Frage | Befund |
|---|---|
| Wer vergibt die autoritative Fassung? | **Keiner zentral.** Jede Datenbank zählt selbst per Trigger. Der Server vergibt keine Fassung; `record_revision` bleibt leer. Für Änderungen des Primary an seiner eigenen DB ist der Zähler eine verlässliche Ordnung. Für Einträge anderer Datenbanken ist er es nicht. |
| Können verschiedene Änderungen dieselbe Fassung bekommen? | **Ja** (RV1). Das passiert bei Primary + Alt-PC2 mit eigener DB und bei getrennten Zeitlinien nach dem Wiederherstellen einer Sicherung. Eine höhere fremde Fassung beweist nicht, dass sie die Primary-Änderung kennt (RV1: Fassung 3 vom PC2 verdrängt das Telefon des Primary). |
| Wie wirken die Trigger beim Anwenden? | Der Anwendepfad setzt `revision` aus dem Schnappschuss. Bei kleinerer Fassung läuft sie rückwärts (S1). Bei gleicher Fassung mit anderem Inhalt **zählt der Trigger hoch** (RV2); danach weicht der Stand von jedem Log-Eintrag ab. Bei größerer Fassung wird sie übernommen. |
| Wie werden eigene, enthaltene Änderungen erkannt? | Nur über Inhaltsgleichheit mit dem eigenen Ausgangskorb (`ownKey`). Der Log trägt keine Herkunft und keine Kennung (RV4). Eine Aufräumung gesendeter Zeilen (7 Tage, `changelog-retention.ts`) ist geplant, **aber nirgends eingebunden** (Korrektur in B2.1a); Zeilen verschwinden heute nur durch Wartungsskripte (z. B. D4). Fehlt die Zeile, fehlt der Beleg (RV3). |
| Wie werden ungesendete lokale Änderungen geschützt? | Heute gar nicht. Belegbar sind sie über `sync_changelog.synced IN (0,2)` desselben Datensatzes. |

**Der Konflikt mit dem Transaktionsvertrag:**
- Eine fachliche Handlung besteht aus mehreren Einträgen in Tabellen **mit** und **ohne** Fassung. Beispiel Zahlung: `invoices` hat eine Fassung, `payments`, `invoice_lines` und `ledger_entries` nicht.
- Der Log trägt keine Vorgangs- oder Gruppenkennung (RV4). Push-Stapel sind auf 100 Einträge begrenzt, eine Handlung kann also auf zwei Stapel verteilt sein.
- Eine Quarantäne **einzelner** veralteter fremder Einträge (Auftrag Punkt 3) ließe deshalb Zahlung und Buchung ohne passenden Rechnungskopf stehen. Das wäre eine inkonsistente Teilanwendung (Auftrag Punkt 4).
- Die Gegenrichtung, eine „höhere“ fremde Fassung anzuwenden, ist ohne Basisfassung nicht beweisbar richtig (RV1).
- Für fremde Einträge ist die geforderte Revisionsregel mit dem bestehenden Vertrag nicht sicher umsetzbar.

**Was sicher umsetzbar ist (eigene Einträge, ohne Fassungsvergleich mit fremden Zählern):**

**B2.1a: Eigene überholte Echos überspringen, für alle Tabellen.**
- Regel: Der Eintrag ist inhaltsgleich mit einer Zeile o des eigenen Ausgangskorbs, **und** derselbe Datensatz hat dort eine spätere Zeile (id > o.id; gesendet, ungesendet oder `synced=2`, auch ein Löschen). Dann bleibt er ohne Wirkung und wird gezählt, aber nicht in die Quarantäne gelegt.
- Ordnung: die Laufnummer der eigenen DB, also eine echte, eigene Ordnung, keine Uhrzeit und kein fremder Zähler.
- Abgedeckt: F-B2-1 (a) Rückstand über 100, (b) Wettlauf, (c) `synced=2`; die eigene Wiederbelebung nach einem eigenen Löschen. Die Fassung läuft für eigene Echos nicht mehr rückwärts (F-B2-2 für den Primary).
- Zusammengehörigkeit: Kopf und Zeilen einer eigenen Handlung werden gleich entschieden, weil jede Zeile einzeln ihren späteren eigenen Eintrag hat.
- Recovery: Nach dem Wiederherstellen fehlen die späteren Zeilen im Ausgangskorb, der Eintrag wird angewendet (S6 bleibt grün).
- Grenze: Fehlt die eigene Zeile (geplante Aufräumung, Wartungsskript), gilt das heutige Verhalten. Umgesetzt mit Echo-Markierung statt Inhalt allein, s. Abschnitt 6.

**Optionen für fremde Einträge:**

1. **(empfohlen)** Für fremde Einträge bleibt das heutige Verhalten, bis Schritt 2 jedem Eintrag eine Vorgangskennung und eine Basisfassung gibt. Die Server-Spalten `operation_id` und `record_revision` gibt es schon. Danach werden ein Vorgang ganz angewendet oder ganz in die Quarantäne gelegt und echte Konflikte erkannt. Heute schreiben keine fremden Rechner (PC2 bleibt bis zum Update aus); das Restrisiko steht in der Release-Notiz.
2. Quarantäne je Push-Stapel (gleiches `created_at`). Unvollständig, weil eine Handlung über die 100er-Grenze verteilt sein kann.
3. Nach dem ersten fremden Konflikt alle weiteren fremden Einträge anhalten. Das ist konsistent, aber blockierend: ein Head-of-line-Stall, den die Quarantäne gerade abgeschafft hat.

Entscheidung nötig: B2.1a umsetzen (ohne den Fremd-Teil von Punkt 3) und Option 1 für fremde Einträge?

## 6. B2.1a: Schutz vor eigenen überholten Echos (umgesetzt, Review ausstehend)

Freigabe: B2.1a + Option 1 (Owner, 09.12.). Fremde Einträge bleiben im Vertrag unverändert.

### Regel

Ein abgeholter Eintrag wird **nicht** angewendet, wenn beides gilt:
1. **Eigen, belegt:** Diese Datenbank hat einen Eintrag mit genau diesem Inhalt (Tabelle, Datensatz, Aktion, `data`) **geschoben**, und sein Echo steht noch aus (`sync_changelog.echo_pending = 1`).
   - Gesetzt wird die Markierung erst **nach** der Annahme durch den Server (`MARK_PUSHED_SQL`).
   - Verbraucht wird sie vom ersten passenden Echo, in der Reihenfolge des Ausgangskorbs. Das ist dieselbe Reihenfolge, in der der Server die Einträge ablegt.
2. **Überholt:** Für denselben Datensatz gibt es in **dieser** Datenbank einen späteren eigenen Eintrag: höhere Laufnummer `id`, egal ob gesendet, ungesendet, `synced=2`, Löschung oder Neuanlage.

Alles andere wird wie bisher angewendet (`unproven`, `own-current`). Das sind fremde Einträge, eigene ohne Beleg und das jeweils jüngste eigene Echo.

Die Entscheidung stützt sich **nicht** auf den Inhalt allein, die Herkunft, die Uhrzeit oder die Fassungsnummer.

### Code

- `src/core/sync/own-echo.ts` (neu): `claimOwnEcho`, `MARK_PUSHED_SQL`.
- `sync-service.ts`:
  - Der Push markiert nach der Annahme.
  - Der Pull merkt sich den Server-Inhalt **vor** der Bildvorbereitung.
  - Im Anwende-Schritt läuft erst die Foto-Prüfung (PP-12 unverändert), dann `claimOwnEcho`, dann `applySyncChange`.
  - Gezählt und protokolliert wird mit `console.info`.
- `schema.sql` und eine Migration in `database.ts`: Spalte `echo_pending INTEGER NOT NULL DEFAULT 0` (Bestand 0, alte Zeilen gelten nie als Beleg) und Index `idx_sync_changelog_record (table_name, record_id, id)`.
- Nicht geändert: `applyUpsert`, der Vertrag und die Quarantäne, `cursor-store`, der Server (Rust), der Push-Rumpf und die Befehle.

### Warum der Inhalt allein nicht reicht (Owner-Vorgabe), und wie die Markierung das löst

- **A→B→A mit Wiederherstellung (E8):** Die Sicherung enthält die Einträge A1 und B2. Nach der Sicherung wurde wieder A geschrieben (A3, gleicher Inhalt wie A1). Eine Regel nur nach Inhalt hielte A3 nach dem Wiederherstellen für ein überholtes Echo von A1 und verlöre es. Mit der Markierung ist A1 längst verbraucht (`echo_pending = 0`), also bleibt A3 unbelegt und wird angewendet.
- **Gleicher Inhalt aus verschiedenen Vorgängen**, beide geschoben und ausstehend: Sie werden in der Reihenfolge des Ausgangskorbs verbraucht. Das ist korrekt, weil der Server eigene Einträge in dieser Reihenfolge ablegt.

### Transaktionen und Zusammengehörigkeit (E4, reale Vorgänge)

Echte Befehle des Hauses in der Node-Umgebung:
- Einkauf mit Zeilen, Lot und Buchung;
- Rechnung mit Zeilen, Lot-Verbrauch und Buchung;
- zwei Zahlungen mit Buchung;
- Kommission mit Artikel, Verkauf und Auszahlung.

Zusammen sind das 31 Changelog-Einträge in `invoices`, `invoice_lines`, `payments`, `ledger_entries`, `stock_lots`, `purchases`, `consignments` und weiteren Tabellen.

Geprüft wurde die 100er-Grenze an **jeder** der 31 Schnittstellen. Nach dem ersten Lauf und nach allen Läufen ist der Gesamtstand aller 60 Sync-Tabellen zeilengenau gleich dem Stand vor dem Abgleich.

Begründung:
- Jede Entscheidung betrifft genau einen Datensatz und lässt ihn entweder auf seinem lokalen Stand (überholt) oder wendet sein jüngstes eigenes Echo an (gleich dem lokalen Stand).
- Ein eigener Vorgang kann dadurch nicht in einen Zustand geraten, den es lokal nie gab.
- Mit dem alten Code weichen Schnittstellen ab: Ein Rechnungskopf, ein Lot oder eine Kommission fällt zurück, während Zahlung und Buchung bleiben. Das ist genau die inkonsistente Teilanwendung, die B2.1a beseitigt.

Die Entscheidung, das Verbrauchen der Markierung, die Quarantäne und der Stand laufen in **einer** Anwende-Transaktion. Ein Abbruch rollt auch die Markierungen zurück (E6).

### Recovery

- **Wiederherstellung einer älteren Sicherung (E8, E9):** Markierung und spätere Einträge liegen in derselben Datei wie die Daten. Spätere eigene Arbeit kommt vollständig zurück, auch wenn die Sicherung zwischen Push und Pull entstand (ausstehendes Echo).
- **Ohne Historie:** Auch wenn die geplante Aufräumung die älteren Zeilen der Sicherung entfernt hätte (E8, geplant, heute nicht eingebunden), wird angewendet wie bisher.
- **Unterbrochener Push (E5):**
  - Der Server hat die Einträge, die Antwort geht verloren.
  - Es entstehen doppelte Einträge.
  - Es gibt keine Doppelwirkung, keine zweite Buchung und keinen zweiten Beleg. Bestand und Zahlungen bleiben unverändert.
- **Unterbrochener Pull, Neustart, abgebrochene Anwende-Transaktion (E6):** Die Markierungen bleiben stehen oder werden zurückgerollt. Die Wiederholung entscheidet richtig.
- **Löschung (E7):**
  - Ein verspätetes Anlage-Echo stellt nichts wieder her.
  - Bei Löschung und Neuanlage überlebt die Neuanlage das Echo der Löschung.

### Testnachweise

| Test | Ergebnis |
|---|---|
| `test/b2-sync/self-echo-protection.test.ts` (echter `syncNow` gegen geordnetes Server-Log, echte Befehle) | **36/0** |
| Negativkontrolle `B21A_NEG=1` mit `sync-service.ts` aus HEAD (`e97f311e`) | **7/10 Schutzprüfungen rot**: E1, E2, E3 (synced=2 dauerhaft verloren), E4, E7 ×2 und E11 (der veraltete PC2-Auftrag geht durch). Grün bleiben nur die Endstand-Prüfungen, die auch alt konvergieren. |
| `test/b2-sync/sync-integrity-audit.test.ts` | 28/0. Die BEFUND-Prüfungen gelten weiter: `applyUpsert` selbst ist unverändert, der Schutz sitzt im Pull. |
| Zwei-App-Lauf `test/e2e/self-echo-b21a.e2e.mjs`: echter Test-Primary (B2.1a-Bau) und Test-Client als PC2, isoliert (Port 3011, eigene Datenordner). PC2 schreibt per Befehl X, dann 110 andere Änderungen, dann Y; „Sync Now“ schiebt 100. | **17/0** (`B21A_SELF_ECHO_E2E_PROVED`): Nach dem Lauf steht Y mit Fassung 3. Ein PC2-Auftrag mit „gesehen 2“ wird mit `RECORD_CHANGED` abgelehnt. Primary-Seite und PC2 (`customers.get`) zeigen Y; es bleiben keine ausstehenden Echos. Produktion unberührt (Changelog 7762/7819 unverändert). |
| Negativkontrolle Zwei-App mit dem Primary-Bau vor B2.1a (`B21A_ALT=1 LATAIF_E2E_MIXED_VERSION=1`) | **14/0** (`B21A_NEGATIVE_CONTROL_REPRODUCED`): Das Echo X überschreibt Y, die Fassung fällt von 3 auf 2. Der veraltete PC2-Auftrag geht durch (ABA), Y ist endgültig verloren. |

### Stand der Findings nach B2.1a

| Finding | Stand |
|---|---|
| F-B2-1 eigenes älteres Echo überschreibt Neueres | **Teilweise behoben:** für eigene, belegte Echos im Pull (Rückstand > 100, Speichern im Lauf, `synced=2`, Löschung/Neuanlage). Offen sind eigene Echos ohne Beleg (fehlende Changelog-Zeile durch Wartung, geplante Aufräumung) und die zweite Kopie eines doppelt geschobenen Eintrags. Beide konvergieren, sobald der neuere eigene Eintrag zurückkommt; das S1b-Risiko besteht dort weiter. Ein Echo mit abgelehntem Foto wird wie bisher in die Quarantäne gelegt; seine Markierung bleibt stehen. |
| F-B2-2 Fassung läuft rückwärts | **Teilweise behoben:** nicht mehr durch eigene belegte Echos (E1, E11). Durch fremde Einträge und unbelegte eigene weiterhin möglich. |
| F-B2-3 veralteter fremder Vollschnappschuss | **Offen** (Option 1, Schritt 2: Vorgangskennung, Änderungsidentität, Basisfassung). PC2 und Mobile bleiben aus. |
| F-B2-4 22 Tabellen ohne Fassung | **Offen** (Schritt 3). B2.1a braucht keine Fassung und schützt diese Tabellen gegen eigene Echos mit. |
| F-B2-5 Schreiben ohne Changelog-Eintrag | **Offen** (Schritt 5). Ein Echo kann einen ungetrackten Schreibvorgang weiter überschreiben, wenn es das jüngste eigene ist. |
| Wettlauf lokaler Masken-Schreibvorgänge (Schritt 4) | **Wirkung behoben**, sobald der Schreibvorgang getrackt ist (E2). Die Exklusivität selbst ist nicht geändert. |

### Offene Schutzlücken (ausdrücklich)

- **Gleicher Inhalt wie ein ausstehendes eigenes Echo, aber fremd:** Ein fremder Eintrag (Alt-PC2) oder ein Eintrag einer verworfenen Zeitlinie mit *exakt* demselben Vollschnappschuss verbraucht die Markierung. Er wird übersprungen, wenn der Datensatz hier danach weiter geändert wurde. Das echte Echo gilt dann als unbelegt und wird wie bisher angewendet. Der Schutz gilt in diesem Fall nicht, Daten gehen dadurch aber nicht verloren: Übersprungen wird nur ein Stand, den es hier schon gab und der hier überholt ist. Erst Schritt 2 (Änderungsidentität) schließt das.
- **Markierungen ohne Echo:** Beim Erstkontakt mit einem Server wird ein belegter eigener Anfang per Stand übersprungen (`reconstructed`), seine Markierungen bleiben stehen. Folge wie im ersten Punkt.
- **Zweite Kopie eines doppelt geschobenen Eintrags** (Antwort verloren): unbelegt, wird wie bisher angewendet. Liegen beide Kopien im selben Pull-Fenster, ist das ohne sichtbare Wirkung.
- **Neuere Arbeit nach dem Wiederherstellen gegen Einträge der verworfenen Zeitlinie:** Das verhält sich wie bisher (fremd-ähnlich); Teil von Schritt 2.

## 7. B2.2: Änderungsidentität und Vorgangsgruppen (Architektur, kein Produktivcode)

Basis `e007692c`. Der B2.1a-Schutz bleibt. Kein Finding wird hier als behoben markiert.

Nachweise:
- `test/b2-sync/transaction-grouping-audit.test.ts` (12/0): Ist-Vertrag und Messung der echten Hausvorgänge.
- `scripts/maint/b2-prod-integritaet-audit.mjs`: read-only, nur auf Kopien.

### 7.1 Ist-Vertrag (am Code bestätigt)

| Baustein | Befund |
|---|---|
| Schreiber des Server-Logs | **Nur der eigene Prozess des Primary** (`legacy_sync_caller_is_self`, Selbst-Token `self-desktop`, seit v0.8.59). PC2 (auch 0.8.101) und Handy bekommen 403 `LEGACY_SYNC_DISABLED` und schreiben über Befehle in das Haus des Primary. Produktion: 7 812 Einträge von `self-desktop`, 5 historische von `user-owner` (25.08.). |
| **Korrektur zu F-B2-3** | Ein veralteter *fremder* Vollschnappschuss kann heute **nicht** mehr neu in den Log kommen. Im Log sind nur die 5 historischen Einträge fremd. Erreichbar ist F-B2-3 nur noch beim erneuten Einspielen ab einem Stand vor dem 25.08. (Neuaufbau, sehr alte Sicherung). Abschnitt 2 und 5 („Alt-PC2 0.8.101“) sind damit überholt. |
| Eindeutige Änderungskennung | **Fehlt.** Weder Push (`SyncPushChange`: table/record/action/data) noch Pull (`SyncChange`) tragen eine. Die Server-Spalte `operation_id` existiert (Migration v0011), ist ohne Eindeutigkeit und in Produktion zu 0 % befüllt. |
| Herkunft, Datenbankidentität | Der Server kennt `user_id` (= `self-desktop`), nicht die Datenbank. Die Datenbank hat keine eigene Kennung. Bindungen bestehen über den Server-Fingerprint und die Install-ID (Server), nicht über die Business-DB. |
| Laufnummer | Lokal `sync_changelog.id` (AUTOINCREMENT). Nach dem Wiederherstellen einer Sicherung läuft sie vom Sicherungsstand weiter, **kollidiert** also mit den Nummern der verworfenen Zeitlinie. Taugt deshalb nicht als Kennung auf dem Draht. |
| Vorgangskennung | **Fehlt.** Lokal gibt es die äußerste Transaktion (`transaction-context`: `enterTransaction`/`commitLedgerTransaction`, Folgen beim Commit). Ledger-Buchungen tragen eine eigene `transaction_id` (nur Hauptbuch). |
| Basisfassung | Fehlt auf dem Draht. Die Fassung steht nur im Schnappschuss (`data.revision`). Die Server-Spalte `record_revision` ist unbefüllt. |
| Push-Bestätigung | Nur `{"synced": count}`. Der Client markiert blind die gesendeten Zeilen. Geht die Antwort verloren, wird erneut gesendet, und es entsteht eine **zweite Server-Zeile** (keine Idempotenz). |
| Server-Atomik | Ein Push-Stapel wird in **einer** IMMEDIATE-Transaktion angelegt; die Einträge eines Stapels liegen zusammenhängend. |
| Pull, Stand | `id > since ORDER BY id LIMIT 1000`. Der Stand ist an den Fingerprint gebunden und liegt in der Business-DB. Der Nachweis „eigener Anfang“ beim Erstkontakt ist **inhaltsbasiert** (`ownKey`). |
| V2-Protokoll (`operation_protocol.rs`, `cas_engine`) | Inaktiv. Ein anderes Modell: Server-autoritative Fassung und CAS je Datensatz, `canonical_records`. Es passt nicht zum Modell „Primary ist Autorität, Server spiegelt“. Es wiederzuverwenden hieße, eine Parallelarchitektur zu aktivieren; **nicht** vorgeschlagen. |
| B1-Operationsprotokoll (`src/core/operations`, `/api/operations`) | Clientseitig vorhanden, serverseitig **nicht geroutet**, also tot. Nicht wiederverwenden. |
| Wer liest den Server-Log? | Der Primary selbst (Echos, Wiederherstellung) und der SKU-Fallback des Handy-Scanners (`product_by_sku` Schritt 2). Suche und Befehle lesen die Business-DB direkt. |

### 7.2 Vorschlag: Identitätsvertrag (Erweiterung des bestehenden Legacy-Wegs, keine neue Architektur)

1. **Änderungskennung `change_id`:**
   - Erzeugt in `trackChange` als Zufalls-UUID (CSPRNG wie v0.8.32), gespeichert in der neuen lokalen Spalte `sync_changelog.change_id` (eindeutig, wo nicht NULL).
   - Auf dem Draht steht sie im Push-Eintrag; der Server legt sie in der **vorhandenen** Spalte `operation_id` ab, `protocol_version = 3`. Der Pull liefert sie zurück.
   - Sie ist zufällig, nicht aus der Laufnummer abgeleitet. Deshalb gibt es auch nach dem Wiederherstellen einer Sicherung keine Kollision, und gleicher Inhalt aus verschiedenen Vorgängen bleibt unterscheidbar (A→B→A).
2. **Server-Idempotenz:**
   - Neuer Teilindex `UNIQUE (tenant_id, operation_id) WHERE operation_id IS NOT NULL`. Das Anlegen läuft mit `ON CONFLICT DO NOTHING`.
   - Die Antwort nennt je Eintrag `change_id`, `server_id` und `duplicate`. Erneutes Senden erzeugt keine zweite Zeile.
   - Der Client markiert nur die bestätigten Kennungen (`synced = 1`), nicht blind.
   - Das schließt die **B2.1a-Lücke 3** (zweite Kopie nach verlorener Antwort).
3. **Echo-Zuordnung nach Kennung (ersetzt den Inhaltsvergleich für neue Einträge):**
   - **Eigen:** Die `change_id` steht im lokalen Changelog, in beliebigem Zustand.
   - **Überholt:** Wie B2.1a, es gibt einen späteren lokalen Eintrag desselben Datensatzes.
   - **Unbekannte Kennung:** fremd oder verworfene Zeitlinie, wird angewendet (Recovery).
   - Damit ist die **B2.1a-Lücke 1** geschlossen: Gleicher Inhalt verbraucht keine fremde Markierung mehr, weil nichts mehr nach Inhalt zugeordnet wird.
   - Einträge **ohne** Kennung (Historie, und alles vor der Migration) laufen unverändert über B2.1a (`echo_pending`). Es gibt keine nachträglich erfundene Kennung.
4. **Erstkontakt, Serverwechsel, alte Markierungen:**
   - `provenOwnPrefix` belegt den eigenen Anfang über die Kennung statt über den Inhalt.
   - Für den so übersprungenen eigenen Anfang werden die `echo_pending`-Markierungen gelöscht (**B2.1a-Lücke 2**).
   - Der Stand je Fingerprint bleibt unverändert.
   - Verbleibende alte Markierungen betreffen nur Zeilen ohne Kennung.
5. **Identität dauerhaft:**
   - Wartung (Verschlankung, D4, geplante Aufräumung) darf `data` leeren, aber **nie** die Zeile samt `change_id` löschen.
   - Beleg aus der Produktion: Die Verschlankung hat `data` historischer Zeilen umgeschrieben. 57 Server-Einträge haben deshalb kein inhaltsgleiches lokales Gegenstück mehr. Inhalt ist als Identität nicht stabil.
6. **Basisfassung:** `record_revision` wird aus `data.revision` befüllt, zur Diagnose (Rückgangserkennung serverseitig), **nicht** als CAS. Bei einem einzigen Schreiber gibt es keine konkurrierenden Basen. Eine CAS-Prüfung wäre erst bei mehreren Schreibern nötig, und das ist ausdrücklich kein Ziel.
7. **Herkunft:** keine neue Herkunftsspalte. Einziger Schreiber ist `self-desktop` (`user_id`), die Kennung entscheidet. Eine Datenbank-Lineage-ID ist für die Korrektheit nicht nötig und darum nicht vorgeschlagen.

### 7.3 Vorschlag: Vorgangsgruppen

**Messung** (echte Befehle, `transaction-grouping-audit`):

| Vorgang | Einträge | Transaktionen | außerhalb |
|---|---|---|---|
| Einkauf anlegen | 7 | 1 | 0 |
| Rechnung anlegen | 9 | 1 | 0 |
| Zahlung | 4 | 1 | 0 |
| Rückgabe anlegen | 7 | 1 | 0 |
| Rückgabe erstatten | 14 | 1 | 0 |
| Kommission anlegen | 3 | 1 | 0 |
| **Kommission verkaufen (Store `markSold`, Altweg ohne UI-Aufrufer; Korrektur G0)** | **2** | **0** | **2** (seit G0: 2 / 1 / 0) |
| Auszahlung | 3 | 1 | 0 |
| Zahlungsstorno | 4 | 1 | 0 |

Fazit: Die Hausvorgänge liegen je in **genau einer** äußersten Transaktion. Ausnahme ist `markSold` (Kommission und Artikel ohne Transaktion). Ungeprüft sind weitere Store-Wege der Primary-Masken (Inventar ist Schritt G0).

**Vertrag:**
1. **`group_id`** (UUID) wird beim äußersten `enterTransaction()` vergeben. `trackChange` stempelt `group_id` und `group_seq`.
2. Beim äußersten Commit, nach den Commit-Folgen und vor `COMMIT`, setzt `UPDATE … SET group_size = n WHERE group_id = ?` den Abschluss der Gruppe. Ein Rollback verwirft Zeilen und Gruppe.
3. Ein Schreibvorgang außerhalb jeder Transaktion wird eine Einzelgruppe (`group_size = 1`). Das ist der heutige Stand und wird nicht als größere Gruppe erfunden.
4. **Push** schickt nur abgeschlossene Gruppen (`group_size` gesetzt) und teilt keine Gruppe:
   - Der Stapel endet an einer Gruppengrenze.
   - Eine Gruppe über 100 Einträge geht allein, solange sie unter die Rumpfgrenze passt.
   - Ist ein Eintrag zu groß, wird die **ganze** Gruppe lokal gehalten (`synced = 2` für alle Einträge) und sichtbar gemeldet; heute geht der Rest ohne ihn.
   - Nebenwirkung: Die Regel „nur abgeschlossene Gruppen“ schließt auch den Verdacht F-B2-6 (s. u.).
5. **Server:**
   - Neue Spalten `group_id`, `group_seq` und `group_size`.
   - Ein Stapel wird atomar angelegt, Gruppen liegen damit zusammenhängend.
   - Der Pull erweitert das Fenster (1000) bis zum Ende einer angeschnittenen Gruppe.
   - Ist eine Gruppe unvollständig (Anzahl ≠ `group_size`), liefert der Pull nur bis vor die Gruppe und meldet das.
6. **Empfänger (heute nur der Primary selbst):**
   - Er wendet je Gruppe einen SAVEPOINT an.
   - Vergiftung eines Eintrags: Rückroll der ganzen Gruppe, die **ganze** Gruppe kommt in die Quarantäne (gleicher Grund).
   - Unvollständige Gruppe: nicht anwenden, Stand nicht darüber hinaus, benannter Status.
   - Keine Teilanwendung.
7. **Echo-Entscheidung je Gruppe:** Die Entscheidung bleibt je Datensatz (B2.1a), denn eigene Gruppen sind lokal schon konsistent (Nachweis E4). Für fremde und unbekannte Gruppen gilt alles oder nichts.

Historische Einträge ohne Gruppe bleiben Einzelgruppen, auch hier wird nichts erfunden.

### 7.4 Migration und Kompatibilität

- **Lokal:** `ALTER TABLE sync_changelog ADD COLUMN change_id TEXT / group_id TEXT / group_seq INTEGER / group_size INTEGER`, dazu Teil-Unique-Index. Bestand bleibt NULL.
- **Server:** additive Spalten und Teilindex. `SyncPushChange` bekommt optionale Felder (`serde(default)`); Antwort und Pull erweitert. Alte Zeilen bleiben NULL.
- **Primary-Client und Server** stecken im selben Exe, es gibt keinen Mischbetrieb. Ein neuer PC2 oder das Handy merken nichts, weil sie über Befehle schreiben. PC2 0.8.101 wird schon heute abgewiesen.
- **Sicherung und Wiederherstellung:** Kennungen und Gruppen liegen in derselben Datei wie die Daten. Eine wiederhergestellte Sicherung schiebt ihre ungesendeten Einträge erneut; die Kennungen, die der Server schon hat, sind Duplikate (keine Doppelzeile). Einträge der verworfenen Zeitlinie haben unbekannte Kennungen und werden angewendet. Der B2.1a-Recovery-Vertrag bleibt.

### 7.5 Risiken

- **sql.js hat eine einzige Verbindung:** Nicht abgeschlossene Zeilen sind für jeden Leser sichtbar (Grundlage von F-B2-6). Der Gruppenabschluss ist die Gegenmaßnahme.
- **Große Sammelaktionen** (eine Transaktion, Hunderte Einträge, Bilddaten): Rumpfgrenze 50 MB, Einzeleintrag 32 MB. Eine Gruppe über der Rumpfgrenze kann nicht atomar gehen; für sie braucht es eine Regel (lokal halten und melden). Das ist vor der Umsetzung zu entscheiden.
- **Inventar der Schreibwege außerhalb von Transaktionen:** Bleibt es unvollständig, bleiben Teilvorgänge als Einzelgruppen; das ist der heutige Stand.
- **`group_size`-UPDATE im Commit:** Ein zusätzlicher Schreibvorgang je Vorgang, vernachlässigbar.
- **Server-Fensterverlängerung:** Ein Pull-Fenster kann bei einer sehr großen Gruppe über 1000 Zeilen wachsen.

### 7.6 Umsetzungsschritte (je eigener Commit, je mit Negativkontrolle)

| Schritt | Inhalt | Test |
|---|---|---|
| G0 | Inventar aller `trackChange`-Wege außerhalb von Transaktionen (Laufzeitmelder im Test über alle registrierten Befehle und die Store-Wege der Masken), bekannte Mehrzeilen-Wege in `beginLedgerTransaction` fassen (`markSold`) | Gruppen-Audit erweitert: 0 Mehrzeilen-Vorgänge außerhalb |
| I1 | `change_id` lokal und Push; Server speichert, dedupliziert, bestätigt je Eintrag; Markieren nach Bestätigung | Antwort verloren → eine Server-Zeile; Wiederherstellung → keine Kollision; A→B→A |
| I2 | Pull liefert `change_id`; Echo nach Kennung, B2.1a als Rückfall für NULL; `provenOwnPrefix` nach Kennung, Markierungen aufräumen | alle B2.1a-Tests plus die drei Lücken umgedreht |
| G1 | `group_id`/`seq`/`size` lokal, Abschluss beim äußersten Commit; Push nur abgeschlossene Gruppen, keine Teilung | Vorgang über die 100er-Grenze, offene Transaktion wird nicht geschoben (F-B2-6) |
| G2 | Server-Spalten, Fensterverlängerung, Unvollständigkeitserkennung; Empfänger mit SAVEPOINT je Gruppe, Quarantäne je Gruppe | vergiftete Zeile in einer Rechnungsgruppe → ganze Gruppe in der Quarantäne, nichts teilweise angewendet |
| E2E | Zwei-App-Lauf: Rückstand über 100 mit Vorgangsgruppen, verlorene Push-Antwort, Wiederherstellung | wie B2.1a |

### 7.7 Read-only-Audit der Produktion (Kopie vom 09.12., App nicht aktiv, Prüfsummen = Original)

Lauf: `node scripts/maint/b2-prod-integritaet-audit.mjs <kopie>/lataif.db <kopie>/lataif_sync_server.db`. Das Skript verweigert den Produktionsordner. Nichts repariert, nichts deaktiviert.

**Bestätigt ohne Befund:**
- **Fassungsrückgänge in der Historie:** 0 im Primary-Changelog (7 762 Zeilen, id 1…7 762 lückenlos, alles gesendet) und 0 im Server-Log (7 817 Zeilen).
- **Hauptbuch:** 1 745 Buchungen, Soll = Haben = 539 495,648; 0 unausgeglichene Buchungssätze (`transaction_id`).
- **Rechnungen:** 104, `paid_amount` = Summe der Zahlungen bei allen.
- **Bestand:** 124 Artikel mit Lots, Menge = Lot-Rest bei allen; kein Lot außerhalb von 0…Gesamt.

**Bestätigte Abweichungen Primary ↔ Server:** Keine veraltete Überschreibung; der Primary ist jeweils **neuer** als der jüngste Server-Schnappschuss, ohne Changelog-Eintrag. Das sind Fälle von F-B2-5 (ungetrackte Schreibvorgänge).
- 411 Artikel nur `days_in_stock` (Automatik, bewusst ungetrackt).
- 10 Ausgaben: `recurring_template_id` geleert, Fassung +1.
- 3 Ausgabenzahlungen am Primary gelöscht, ohne Lösch-Eintrag.
- 1 Auftrag mit Fassung 19 → 24, also 5 ungetrackte Änderungen.
- 1 Lieferant mit Fassung 1 → 2.
- 1 Agent `total_sales`.
- 1 Artikel `attributes`.

**Korrektur G0 (8.3):** Es sind **17** Datensätze, nicht 15 (Zählfehler im Bericht; die Liste war vollständig). Die Schreibwege sind in 8.3 zugeordnet; „5 ungetrackte Änderungen“ am Auftrag ist falsch, es sind Fassungserhöhungen durch Kind-Trigger.

**Nicht rekonstruierbar:**
- Rücksetzungen in Tabellen ohne Fassung (products, payments, Zeilen).
- Rücksetzungen, die nie von einem späteren getrackten Schreibvorgang eingefangen wurden, hinterlassen keine Spur.
- Bekannt bleibt Ursache B der Altfoto-Umstellung.
- Forderungssaldo je Rechnung: Mit der heutigen Quellenzuordnung der Zahlungsbuchungen ist keine Aussage möglich.

**Hinweis:** 2 Lücken in den Server-IDs (1407, 1409); 57 Server-Einträge ohne inhaltsgleiches lokales Gegenstück (umgeschriebenes `data`, s. 7.2 Punkt 5).

### 7.8 Primary vorübergehend ohne automatischen Sync (Code-Prüfung, nichts deaktiviert)

- **Fachlich unabhängig:**
  - Masken, Befehle von PC2 und Handy, Suche, Scanner (Schritt 1), Sicherungen und Wiederherstellung arbeiten auf der Business-DB.
  - Der Server-Log ist Spiegel, Echoquelle und SKU-Fallback.
  - Ein Betrieb ohne Lauf verliert keine Geschäftsdaten.
- **Sicher nur in der Form „Konfiguration bleibt, Zeitgeber steht“:**
  - `trackChange` schreibt weiter, der Ausgangskorb wächst.
  - Beim Wiederanschluss schiebt jeder Lauf 100 Einträge; der B2.1a-Schutz gilt.
  - Dafür gibt es **keine** Bedienung. `stopAutoSync` wird nur beim Schließen und beim Trennen aufgerufen.
- **Nicht sicher ist der vorhandene Weg „Trennen“** (`clearSyncConfig` + `stopAutoSync`):
  - Danach schreibt `trackChange` **gar nichts** mehr (`isSyncConfigured()` ist falsch).
  - Änderungen in dieser Zeit fehlen dem Server-Log dauerhaft; der Wiederanschluss holt sie nie nach.
  - Folgen: Der SKU-Fallback wird veraltet, und eine spätere Wiederherstellung kann sie nicht aus dem Log rekonstruieren.
  - **Befund (neu), zu entscheiden.**
- Beim Schließen wartet der Ablauf auf einen laufenden Sync, unabhängig von dieser Frage.

### 7.9 Neu entdeckt

- **F-B2-6 (in G0 geprüft, s. 8.2 — auf dem Produktionsweg widerlegt, zweite Linie ergänzt):** `pushChanges` prüft keine offene Transaktion. Hält ein nicht exklusiver lokaler Weg eine Transaktion über einen Wartepunkt offen, könnte ein Lauf deren noch nicht festgeschriebene Changelog-Zeilen schieben. Kommt danach ein Rollback, hätte der Server einen Phantom-Eintrag. Indiz: `productStore` löscht bei gescheitertem Speichern bereits geschriebene Changelog-Zeilen, sie waren also über einen Wartepunkt sichtbar. Gegenmaßnahme: Gruppenabschluss (G1).
- **F-B2-7 (bestätigt am Code):** „Trennen“ beendet das Tracking (7.8).

## 8. B2.2 Freigabe und G0: Transaktionsgrundlage

Basis `598d2be1`.
- Architektur 7.2/7.3 grundsätzlich freigegeben (Owner 10.12.).
- I1, I2, G1 und G2 sind **nicht** umgesetzt.
- Kein Finding außer den hier genannten ist behoben.
- Nachweis: `test/b2-sync/g0-transaction-foundation.test.ts` (34/0). Negativkontrolle mit dem alten Code `G0_NEG=1`: 5 von 8 Schutzprüfungen rot.

### 8.1 Single-Writer bestätigt (alle erreichbaren Schreibwege, Code-Pins SW)

- **Einziger Schreibweg:** Der einzige produktive `INSERT INTO sync_changelog` im Server liegt in `apply_legacy_push_batch` (routes.rs). Alle anderen Fundstellen stehen in `#[cfg(test)]`-Modulen; `transfer_e2e.rs` ist `#![cfg(test)]`.
- **Einziger Aufrufer:** `apply_legacy_push_batch` wird produktiv nur von `sync_push` aufgerufen, Route `/sync/push`, einmal registriert.
- **Erste Prüfung:** `sync_push` prüft zuerst `legacy_sync_caller_is_self`.
- **Wer „self-desktop“ ist:** Der Absender `self-desktop` wird nur angenommen, wenn das Token **byte-gleich** mit dem Token ist, das der Server-Prozess selbst hält (`auth.rs` `is_self_token`, `reauthorize.rs`). Anmelde-, PC2- und Handy-Tokens tragen echte Benutzer-IDs und bekommen 403.
- **Ergebnis:** Der Server-Log hat genau einen Schreiber, den Sync-Lauf des Primary. Pull und Lesewege (SKU-Fallback) schreiben nicht.

### 8.2 F-B2-6: Push liest nicht festgeschriebene Zeilen

**Befund:**
- **Die Push-Funktion selbst** (`pushChanges`) las bisher alle `synced = 0`-Zeilen der einen sql.js-Verbindung, auch die einer offenen Transaktion. Beleg F6c: Mit dem alten Code schiebt ein direkter Push mitten in einer offenen `runOnPrimary`-Transaktion 6 Einträge. Nach dem Rollback stehen sie als Phantom auf dem Server.
- **Auf dem Produktionsweg** passiert das nicht, also **widerlegt**:
  - Der Lauf (`syncNow`) steht in der exklusiven Spur (`runExclusive`).
  - Jede Transaktion über einen Wartepunkt liegt ebenfalls in der Spur. Das sind `runOnPrimary`, `amPrimary` (Reparatur), `createConsignmentOnPrimary`, `officeAction` (beide Aufrufer), Fernaufträge (`runRemoteCommand`) und die Artikelanlage mit Fotos (Zwischenstand über Wartepunkte, Rücknahme per Hand, `runExclusiveUnless`).
  - Synchrone Transaktionen ohne Wartepunkt können vom Zeitgeber nicht unterbrochen werden (ein Thread).
  - Belege: F6a (Rollback) und F6b (Commit) zeigen, dass der Lauf wartet und danach nur Festgeschriebenes schiebt; F6d zeigt, dass ein Absturz im Wartepunkt nichts auf dem Server zurücklässt. Alle drei sind auch mit altem Code grün.
- **Spur-Vertrag (Pin):** Ein Quelltext-Scan meldet jede Transaktion mit `await` zwischen Beginn und Ende. Erlaubt sind nur die vier bekannten Klammern; eine neue schlägt den Test rot.

**G0-Änderung (zweite Linie, keine neue Transaktionsarchitektur):**
- `pushChanges` wirft bei offener Transaktion den benannten Fehler `[Sync] push darf nicht in einer aktiven Transaktion laufen`. Das ist symmetrisch zur bestehenden Pull-Prüfung.
- Der Lauf endet damit sichtbar mit Fehlerstatus, der nächste Lauf schiebt normal.
- Die Spur schließt diesen Fall heute aus; die Prüfung fängt einen künftigen Weg am Zeitgeber vorbei ab.

**Abgrenzung (nicht G0):**
- Der Push schiebt auch Festgeschriebenes, das noch nicht auf der Platte steht; das Speichern läuft verzögert.
- Stürzt der Primary danach ab, hat der Server Einträge, die der Primary-Datei fehlen. Der Pull wendet sie als unbekannt an (Recovery-Vertrag), die Daten kommen also zurück.
- Mit I1/I2 wird dieser Fall per Kennung eindeutig.
- Kein Datenverlust, kein Phantom; dokumentiert, nicht geändert.

### 8.3 markSold (G0-Änderung)

- **Aufrufer:** `useConsignmentStore.markSold` hat **keinen** produktiven Aufrufer mehr: keine Maske, kein Befehl. Der Primary verkauft über `recordSales` in `runOnPrimary`, PC2 und Handy über Befehle. Die Bezeichnung „Primary-Maske“ in 7.3 war falsch. Der Weg bleibt als Altweg; Tests und die Altweg-Regeln bei Rückgabe, Auszahlung und Verbindlichkeiten beziehen sich auf ihn.
- **Änderung:** Kommission und Artikel samt Changelog laufen jetzt in **einer** `atomar`-Klammer. Das ist die bestehende Ledger-Transaktion; innerhalb einer offenen Klammer ist sie ein Teil von ihr. Bei einem Fehler wird die Liste neu gelesen. Werte, Ereignis `consignment.sold` und Speichern bleiben unverändert.
- **Belege:**
  - M1: 2 Einträge in genau einer Transaktion; Kommission 240 / Auszahlung 960 wie bisher; die Teilauszahlung danach (`consignments.record_payout`, mit Fassung) funktioniert.
  - M2: Ein Fehler am Artikel lässt die Kommission nicht „sold“ zurück und keinen Changelog-Eintrag stehen. Mit altem Code rot.
  - M3: Innerhalb einer äußeren Klammer nimmt deren Rollback alles zurück.
- **Nachbartests grün:** consignment-integrity 96/0, agent-handoff 95/0, payout-model-edit 110/0, financial-actions 196/0, client-financial-ui 23/0, commercial-revision-coverage 81/0, f9 51/0, r5f 176/0, self-echo 36/0, sync-integrity-audit 28/0, transaction-grouping-audit 12/0, r5b 13/0, r6f 233/0, purchase-inbox 71/0, upload-queue 51/0.

**G0-Rest, offen und nicht vermischt:**
- Ein statischer Scan der Stores findet etwa 95 Store-Aktionen ohne eigene Klammer, die Changelog schreiben.
- Die meisten laufen zur Laufzeit innerhalb eines Hausbefehls oder von `runOnPrimary` und damit in einer Transaktion.
- Welche davon die Primary-Maske **direkt** mehrzeilig ohne Klammer aufruft, ist nicht vollständig zur Laufzeit inventarisiert. Bekannt sind `recurringExpenseStore.deleteTemplate` (8.4) und `deleteDocument`.
- Folge für G1: Solche Wege würden Einzelgruppen statt einer Gruppe. Vor G1 ist ein Laufzeit-Inventar über die Masken nötig.

### 8.4 Produktionsbefunde präzisiert (Kopie 09.12., read-only)

17 Datensätze weichen fachlich ab, dazu 411 nur bei `days_in_stock`. Die Zahl 15 im Bericht war ein Zählfehler.

| # | Datensätze | Ursache (Schreibweg) | Art | Risiko Recovery / Geschäftsdaten |
|---|---|---|---|---|
| 1 | 10 Ausgaben, `recurring_template_id` → NULL, Fassung +1 per Trigger | `recurringExpenseStore.deleteTemplate` (Maske Ausgaben, 02.12. 13:51 alle 5 Vorlagen gelöscht): Die Vorlagen-Löschung wird getrackt, das `UPDATE expenses … = NULL` **nicht** | **echte Sync-Lücke, Code noch aktiv** | Recovery stellt die Ausgaben mit Verweis auf gelöschte Vorlagen her (hängender Verweis, nur Anzeige/Generator); Beträge, Zahlungen und Buchungen nicht betroffen. Niedrig. |
| 2 | 3 Ausgabenzahlungen nur auf dem Server (25.11., 29.11.) | Ausgabe getrackt gelöscht, ihre Zahlungen ungetrackt (vor v0.8.118); seit v0.8.118 `deleteExpensePaymentsTracked`. Die beiden anderen Löschstellen (Beteiligung, Produktion) tracken. | **historische Sync-Lücke, behoben** | Ein Neuaufbau aus dem Log setzt 3 verwaiste Zahlungen (180 / 15 / 19 BHD) ohne Ausgabe ein; Auswertungen, die Zahlungen ohne Join summieren, wären falsch. Mittel bei Neuaufbau, heute ohne Wirkung. |
| 3 | 1 Auftrag, nur `revision` 19 → 24 | Kind-Trigger (`order_lines` / `order_payments`) erhöhen die Auftragsfassung; die Kindzeilen sind getrackt, die Auftragszeile nicht neu | **abgeleitet** (Fassung) | Daten vollständig; nach Recovery ist die Fassung niedriger, was höchstens einen Fassungskonflikt auslöst. Niedrig. |
| 4 | 1 Lieferant, nur `revision` 1 → 2, `updated_at` unverändert | `UPDATE suppliers` ohne Wertänderung (Trigger zählt jede Änderung); Weg nicht eindeutig zugeordnet | **abgeleitet**, Ursache offen | Keine Datenabweichung. Niedrig. |
| 5 | 1 Agent `total_sales` 0 → 250 | Automatik `agent_transfer.sold` (`automation-handlers.ts`) zählt den Zähler ungetrackt hoch | **gespeicherter Zähler, ungetrackt** | Recovery verliert den Zähler (Anzeige); er ist aus den Transfers berechenbar. Niedrig. |
| 6 | 1 Artikel `attributes` (Material → Beschreibung) | Start-Migration in `database.ts` (Spare-Part-Material-Backfill), läuft vor jedem Sync | **Migration, deterministisch** | Läuft bei Recovery erneut. Keins. |
| 7 | 411 Artikel `days_in_stock` | `updateDaysInStock` beim Start und periodisch | **berechnet, absichtlich lokal** | Wird neu berechnet. Keins. |

Kein Fall ist eine veraltete Überschreibung, ein Fassungsrückgang oder ein Buchungsfehler. Repariert wurde nichts.

### 8.5 Große Vorgangsgruppen: technischer Vertrag (Owner-Entscheidung 10.12., vor G1/G2 umzusetzen)

**Regel:** Mehrere Transportteile sind erlaubt, eine teilweise fachliche Anwendung nie.

1. **Lokal:** Eine Gruppe ist **abgeschlossen**, wenn beim äußersten Commit `group_size` gesetzt wurde. Offene Gruppen gibt es außerhalb einer Transaktion nicht. Nur abgeschlossene Gruppen sind sendbar.
2. **Transportteile:**
   - Der Push zerlegt eine Gruppe in Teile in `group_seq`-Reihenfolge, je Teil unter der Rumpfgrenze und höchstens 100 Einträge.
   - Jeder Eintrag trägt `change_id`, `group_id`, `group_seq` und `group_size`.
   - Ein Teil enthält nie Einträge einer **späteren** Gruppe vor dem Ende der laufenden Gruppe; die Reihenfolge im Ausgangskorb bleibt.
3. **Server, Staging statt Log:**
   - Teile einer noch unvollständigen Gruppe landen in `sync_group_staging` (dauerhaft, `UNIQUE(tenant_id, change_id)`), **nicht** im Log.
   - Erst wenn `count = group_size` und die `group_seq` lückenlos sind, verschiebt der Server die ganze Gruppe in **einer** Transaktion in `sync_changelog` (zusammenhängende IDs) und löscht das Staging.
   - Der Pull sieht nur vollständige Gruppen; der Empfänger muss keine Teilgruppen mehr behandeln.
4. **Bestätigung je Eintrag:**
   - Die Antwort nennt je `change_id`: `staged`, `committed` (mit `server_id`) oder `duplicate`.
   - `staged` bleibt lokal `synced = 0` mit einer Markierung „im Staging“, wird also nicht als gesendet gezählt. Erst `committed` oder `duplicate` setzt `synced = 1`.
   - Ein Eintrag ist nie teilweise bestätigt.
5. **Verlorene Antwort, Neustart:**
   - Das erneute Senden derselben `change_id` ist idempotent (Staging-Unique bzw. Log-Unique).
   - Nach einem Neustart sendet der Client die Gruppe ab ihrem ersten nicht `committed` Eintrag erneut. Der Server ergänzt das Staging oder meldet `duplicate`.
   - Staging überlebt einen Server-Neustart, weil es in derselben Datei liegt.
6. **Kein stilles Verwerfen:**
   - Staging-Einträge werden nie automatisch gelöscht.
   - Bleibt eine Gruppe länger als eine Frist unvollständig (Vorschlag 24 h), meldet der Server sie als `GROUP_STALLED` in Status und Diagnose.
7. **Keine Dauerblockade ohne Anzeige:**
   - Kann eine Gruppe nicht gesendet werden (ein Eintrag über der Einzelgrenze, Schemaverstoß), wird **die ganze Gruppe** lokal als `blocked` markiert (heute `synced = 2` je Eintrag), mit sichtbarem Fehlerzustand und Grund in der Sync-Anzeige.
   - Spätere, unabhängige Gruppen laufen weiter. Die Reihenfolge je Datensatz bleibt, weil eine spätere Gruppe, die einen Datensatz der blockierten Gruppe berührt, ebenfalls gehalten wird. So wird kein neuerer Stand vor einem älteren angewendet.
   - Der Owner entscheidet über die Auflösung (Wartungsweg); nichts verschwindet automatisch.
8. **Empfänger:** Er wendet je Gruppe in einem SAVEPOINT an. Ein vergifteter Eintrag lässt die ganze Gruppe zurückrollen und kommt in die Quarantäne, mit gleichem Grund für alle Einträge; der Stand geht nicht darüber hinaus, ohne dass die Gruppe in der Quarantäne steht.
9. **Historische Einträge** (ohne Gruppe) gelten als Einzelgruppen der Größe 1 und gehen ohne Staging direkt in den Log.
10. **Tests vor Freigabe G1/G2:**
    - Gruppe über 100 und über der Rumpfgrenze;
    - Antwortverlust nach jedem Teil;
    - Neustart von Client oder Server zwischen den Teilen;
    - doppeltes Senden;
    - blockierter Eintrag in der Gruppenmitte, Folgegruppen auf anderen und auf denselben Datensätzen;
    - vergiftete Gruppe beim Empfänger;
    - Fristmeldung.

### 8.6 Betrieb ohne Sync: sichere Pause (mögliche Erweiterung, nicht umgesetzt)

F-B2-7 ist akzeptiert: „Trennen“ ist **nicht** für einen vorübergehenden Primary-only-Betrieb zu verwenden. Es löscht die Konfiguration, und `trackChange` schreibt danach nichts mehr.

Mögliche Erweiterung „Sync pausieren / fortsetzen“:
- **Zustand:** `lataif_sync_paused = 1` (localStorage) neben unveränderter URL und unverändertem Token. `isSyncConfigured()` bleibt wahr, `trackChange` schreibt weiter.
- **Pause:** `stopAutoSync()`. `syncNow` weist ab, solange pausiert ist (benannter Status „paused“). Der Ausgangskorb wächst sichtbar; die Anzeige zeigt die Anzahl.
- **Resume:** Pause-Markierung entfernen, `startAutoSync()`, sofortiger Lauf. Der Rückstand geht mit 100 Einträgen je Lauf, geschützt durch B2.1a (später I1/I2).
- **Nicht betroffen:** Sicherungen, Wiederherstellung, PC2- und Handy-Befehle (über den eingebetteten Server) und Masken. Eine Wiederherstellung während der Pause behält den Ausgangskorb der Sicherung (Recovery-Vertrag).
- **Schutz:** „Trennen“ bekommt einen Warnhinweis, dass es das Mitschreiben beendet. Optional schreibt `trackChange` auch ohne Konfiguration, damit ein späterer Anschluss vollständig ist; das ist eine eigene Entscheidung.

## 9. B2-I1: dauerhafte Änderungskennung (umgesetzt, Basis `ebf3ea72`)

**Umfang** (I1 aus 7.6): Kennung lokal und im Push. Der Server speichert, dedupliziert, meldet Konflikte und bestätigt je Eintrag. Der Client markiert nur nach Einzelbestätigung.

**Nicht enthalten (I2):**
- Der Pull liefert die Kennung **nicht**. Der gestellte Server im Test entfernt sie ausdrücklich.
- Die Echo-Zuordnung bleibt B2.1a (Inhalt + `echo_pending`).
- Der Erstkontakt (`provenOwnPrefix`) bleibt inhaltsbasiert.
- Ein Pin hält fest, dass `own-echo.ts` und `cursor-store.ts` noch ohne Kennung arbeiten.
- G1/G2 sind unberührt.

### 9.1 Vertrag

| Punkt | Umsetzung |
|---|---|
| Vergabe | `trackChange` (`sync-service.ts`) und die zwei Medienkern-Schreiber (`coordinator.ts`) setzen `change_id = uuid v4` (Paket `uuid`, CSPRNG) **im selben INSERT** wie die Änderung. Die Kennung gehört damit zur Transaktion des Vorgangs: Ein Rollback nimmt beide zurück (U2), und ein Phantom ist nicht möglich. Ein Pin verlangt, dass es außer diesen beiden Dateien keinen Changelog-Schreiber gibt. |
| Lokal | Spalte `sync_changelog.change_id` (Schema und Migration) mit Teil-Unique-Index `idx_sync_changelog_change_id WHERE change_id IS NOT NULL`. Bestand bleibt NULL; für historische Einträge wird nichts erfunden (U9). |
| Stabil | Die Kennung steht in der Zeile; jedes erneute Senden (Wiederholung, Neustart, verlorene Antwort) schickt dieselbe (U3, U4). |
| Draht | `SyncPushChange.change_id: Option<String>` (`serde(default)`). Historische Einträge senden den Schlüssel gar nicht (U6). Der Server nimmt nur kanonische UUIDs in Kleinbuchstaben an, sonst 400 und nichts geschrieben. |
| Server | Ablage in der **vorhandenen** Spalte `operation_id` (v0011), `protocol_version = 3`. Migration **v0021**: `UNIQUE (tenant_id, operation_id) WHERE operation_id IS NOT NULL`. Die Spalte war unbefüllt (Produktion 0/7 817); das inaktive V2-Protokoll nutzt eigene Tabellen (`operations`), es gibt also keinen Vertragskonflikt. |
| Idempotenz | Gleiche Kennung mit gleichem Inhalt (Tabelle, Datensatz, Aktion, `data`) → `duplicate` mit der vorhandenen `server_id`, keine zweite Zeile. Das gilt auch zweimal im selben Stapel. |
| Konflikt | Gleiche Kennung mit anderem Inhalt → **409** `SYNC_CHANGE_ID_CONFLICT` mit den Kennungen. Der ganze Stapel schreibt nichts, nichts wird überschrieben. Der Client hält die Einträge (`synced = 2`, wie zu große Einträge), der Lauf endet sichtbar mit Fehler, die übrigen gehen im nächsten Lauf (U5). |
| Bestätigung | `{"synced": neu, "results": [{change_id, status, server_id}]}` in der Reihenfolge der Anfrage, gebildet in der Transaktion und erst **nach `tx.commit()`** herausgegeben. Bei einem DB-Fehler gibt es keinen Commit und keine Bestätigung (Rust `i1_fehler_im_stapel_bestaetigt_nichts`). |
| Markieren | Nur Einträge, deren Bestätigung an derselben Stelle **dieselbe Kennung** und `committed`/`duplicate` nennt. Eine Antwort ohne `results` markiert nichts, sobald ein Eintrag eine Kennung trägt; eine fremde Kennung oder ein 500 markiert ebenfalls nichts (U7). Eine Teilbestätigung markiert den bestätigten Teil, der Rest bleibt `synced = 0`, mit Fehler. B2.1a `echo_pending` wird wie bisher erst danach gesetzt. |
| Wiederherstellung | Die lokale Laufnummer wiederholt sich nach dem Wiederherstellen einer älteren Sicherung, die Kennung nicht: Beide Änderungen stehen je einmal auf dem Server, ohne Konflikt (U8). |
| Single-Writer | Unverändert; die SW-Pins (G0-Test) sind auf die zwei INSERT-Formen in `apply_legacy_push_batch_acked` gehoben. |

### 9.2 SQL-COMMIT und dauerhafte Speicherung

- Der Push läuft nur außerhalb einer Transaktion (G0) und schickt nur festgeschriebene Zeilen. Er kann Zeilen schicken, deren Speichern auf die Platte noch aussteht (verzögertes Speichern).
- **Server festgeschrieben, Markierung lokal verloren** (Absturz nach der Antwort): Nach dem Neustart wird dieselbe Kennung erneut gesendet, `duplicate`, keine zweite Zeile (U4, Rust `…wiederholung…`).
- **Server festgeschrieben, die Zeile selbst lokal verloren:** Der Server hat eine Kennung, die lokal fehlt. Neue Änderungen bekommen neue UUIDs, es gibt also keine Kollision. Der Pull wendet den Eintrag wie bisher als unbewiesen an (Recovery-Vertrag); die Zuordnung per Kennung ist I2.
- **Verlorene Antwort:** lokal `synced = 0`; der nächste Lauf liefert `duplicate` und markiert.

### 9.3 Nachweise

- **Rust** `cargo test --lib b2_i1`: 9/0. Darin: Ablage in `operation_id`/Protokoll 3; Wiederholung idempotent; Konflikt schreibt nichts; doppelte Kennung im Stapel; gemischter Bestand; ungültige Kennung; Teilindex auch am Schreiber vorbei; Fehler ohne Bestätigung; echter Router mit 200/`results`, Wiederholung, 409 und 400.
- **Rust gesamt** `cargo test --lib`: 1129/0 (Migrationslisten um v21 ergänzt: `migrations`, `operation_protocol`, `mobile_upload_tests`).
- **Nachbartests grün** (26 Dateien, u. a. Medien, Kommission/Reparatur Handy, Manifest-Drift 1812/1812, Cursor-Sicherheit 120/0, Verschlankung 63/0, r6f 233/0). Nicht gelaufen: Zwei-App-E2E (kein Exe-Neubau).
- **Client** `test/b2-sync/i1-change-identity.test.ts`: 43/0 (U1–U9, Verdrahtung). Negativkontrolle mit altem `sync-service.ts` (`I1_NEG=1`): **11 von 11** Schutzprüfungen rot. Darunter: keine Kennungen; verlorene Antwort und Neustart erzeugen Doppelzeilen; Konflikt überschreibt bzw. wird blind markiert; Antwort ohne Einzelbestätigung wird blind markiert.
- **Server-Gegenprobe:** Ein Eintrag **ohne** Kennung wird bei Wiederholung weiter doppelt angelegt (Rust `…gemischter_bestand…`). Der Schutz hängt an der Kennung.
- **B2.1a/G0 unverändert grün:**
  - self-echo 36/0; E5 umgedreht: Seit I1 entsteht keine Doppelzeile mehr, B2.1a-Lücke 3 ist damit für neue Einträge geschlossen.
  - g0 34/0.
  - transaction-grouping-audit 12/0; drei Ist-Pins auf den I1-Stand gehoben.
  - Gestellter Server in den drei b2-Tests auf den neuen Vertrag gehoben.

### 9.4 Offene Produktionsbefunde (unverändert offen, nicht Teil von I1)

| Befund | Stand | Nächster Schritt |
|---|---|---|
| Löschen von Ausgabenvorlagen schreibt die Änderung an den Ausgaben nicht mit (`recurringExpenseStore.deleteTemplate`, `UPDATE expenses … recurring_template_id = NULL` ungetrackt; 10 Ausgaben in Produktion) | offen, Code aktiv | Eigener Fix: `trackUpdate` je betroffener Ausgabe in derselben Klammer |
| 3 historische Ausgabenzahlungen nur im Server-Log (Ausgabe getrackt gelöscht, Zahlungen nicht; vor v0.8.118) | Ursache behoben, Altlast im Log | Ein Neuaufbau aus dem Log würde sie verwaist zurückbringen. Owner-Entscheidung, ob Lösch-Einträge nachgetragen werden; nur als Wartungsweg und nicht in I1 |
| F-B2-4 (22 aktualisierbare Tabellen ohne Fassung) | offen, von I1 nicht berührt | Fassungen sind kein Teil von I1; die Kennung ersetzt keine Fassung |
| F-B2-5 (Schreibvorgang ohne Changelog-Eintrag ungeschützt; 8.4: Vorlagen, Agenten-Zähler, Trigger-Fassungen) | offen, von I1 nicht berührt | Laufzeit-Inventar; Wartung darf Zeilen mit Kennung nie löschen (7.2 Punkt 5) |
| Laufzeit-Inventar der ~95 Store-Aktionen ohne eigene Klammer | **erledigt in §11 (G1.0)** | Voraussetzungen 11.5 vor G1 |
| Sichere Sync-Pause/-Fortsetzung (8.6) | dokumentiert, nicht umgesetzt | eigene Erweiterung; „Trennen“ nicht für Primary-only-Betrieb verwenden (F-B2-7) |

## 10. B2-I2: Pull mit Kennung, Eigenecho nach Kennung (umgesetzt, Basis `8eac8270`)

**Umfang** (I2 aus 7.6):
- Der Server-Pull liefert `operation_id` als `change_id` mit. Historische Zeilen haben keinen Schlüssel; es wird nichts erfunden.
- Der Primary erkennt eigene Echos nur noch an der Kennung.
- B2.1a (Inhalt + `echo_pending`) gilt ausschließlich für Einträge ohne Kennung.

G1/G2 bleiben unberührt; Single-Writer-, Revisions- und G0-Verträge sind unverändert.

### 10.1 Code

| Stelle | Änderung |
|---|---|
| `models.rs` `SyncChange` | `change_id: Option<String>`, `skip_serializing_if = None` |
| `routes.rs` Pull | `SELECT … operation_id` |
| `own-echo.ts` | `MARK_PUSHED_SQL` setzt `echo_pending` nur bei `change_id IS NULL`. `claimOwnEcho` sucht nur unter Einträgen ohne Kennung. Neu `decideOwnEcho`: Mit Kennung ist ein Eintrag eigen genau dann, wenn die Kennung im eigenen Ausgangskorb **für denselben Datensatz** steht; ohne Kennung → `claimOwnEcho`. |
| `sync-service.ts` | Das Anwenden ruft `decideOwnEcho` auf, unverändert in der Anwende-Transaktion. |
| `cursor-store.ts` | `provenOwnPrefix` belegt Einträge mit Kennung über `ownChangeIds` und nie über den Inhalt; jede Kennung belegt höchstens einen Eintrag. Für historische Einträge des übersprungenen Anfangs wird beim Neuaufbau je Kopie die älteste passende Markierung verbraucht. Spalten-tolerant für Datenbanken vor I1 (`hasChangeIdColumn`). |

### 10.2 Apply- und Recovery-Vertrag

Eine bekannte Kennung allein führt **nicht** zum Überspringen.
- Übersprungen wird nur `own-superseded`: die Kennung ist eigen und derselbe Datensatz wurde hier danach weiter geändert.
- `own-current` wird angewendet (R1).

| Fall | Ergebnis | Nachweis |
|---|---|---|
| bereits enthaltene eigene Änderung | erkannt per Kennung | K1, E2E S1 |
| überholte eigene Änderung | überschreibt keinen neueren Stand, auch nicht bei Speichern während des Laufs; Fassung unverändert | R2, K4, E2E S1 |
| Restore: fehlende neuere Änderungen | Kennung lokal unbekannt → angewendet | R3, E2E S6 |
| verworfene Zeitlinie nach Restore | gesendete Änderungen kommen vom Server zurück; neue Arbeit bekommt neue Kennungen (lokale Laufnummer wiederholt sich), kein Konflikt | R4, E2E S6 |
| unbekannte Kennung / eigene Kennung für anderen Datensatz | nie „verarbeitet“ → angewendet | R5 |
| gleicher Inhalt, verschiedene Änderungen | unterscheidbar (zwei Kennungen) | R6 |
| Löschen und Neuanlage | Neuanlage überlebt die Echos, spätere Löschung bleibt | R7 |
| verlorene Antwort / doppelte Übertragung | eine Server-Zeile, eindeutiges Echo | K4, E2E S2 |
| Konsistenz | Entscheidung zustandslos aus dem Ausgangskorb, ohne Markierung bei Kennung. Cursor und Anwenden in derselben Transaktion; Abbruch → nichts halb, Neustart → gleiches Ergebnis | R8 |

### 10.3 B2.1a-Lücken

| Lücke | neue Einträge (mit UUID) | historische Einträge (ohne UUID) |
|---|---|---|
| 1 fremder Eintrag mit identischem Inhalt | **geschlossen**: Ein fremder Eintrag (andere oder keine Kennung) verbraucht nichts und gilt als fremd (K2) | **bleibt**: Ein fremder historischer Eintrag gleichen Inhalts kann die Markierung eines eigenen historischen Eintrags verbrauchen. Er kann aber keine Markierung eines Eintrags mit Kennung mehr verbrauchen. |
| 2 verbliebene Markierungen bei Erstkontakt/Serverwechsel | **geschlossen**: Einträge mit Kennung tragen keine Markierung (K3); ein fremder Anfang führt zu `recovery-required` statt zum Überspringen | **verkleinert**: Beim Neuaufbau werden die Markierungen des übersprungenen Anfangs verbraucht (K3h). **Bleibt**: Markierungen historischer Einträge, deren Echo von einem Server nie kommt (Wechsel auf einen Server ohne diese Einträge), bleiben stehen und können von gleichem fremdem Inhalt verbraucht werden. |
| 3 doppelte Übertragung nach verlorener Antwort | **geschlossen** seit I1 (Server-Idempotenz), Echo jetzt eindeutig | **bleibt**: Ein historischer Eintrag wird bei Wiederholung weiter doppelt angelegt (Rust `…gemischter_bestand…`). Der Zähler in `ownPushedCounts` deckt das wie bisher ab. |

Historische Einträge laufen aus: Jeder neue Eintrag trägt seit I1 eine Kennung, ungesendete Altzeilen gibt es nur bis zum ersten Abgleich nach dem Update.

### 10.4 Nachweise

- **Rust**:
  - `cargo test --lib` 1130/0.
  - Neu `i2_pull_liefert_die_kennung_historisch_ohne_schluessel` (echter Router: Kennung im Pull, historische Zeile ohne Schlüssel).
- **Client** `test/b2-sync/i2-identity-pull.test.ts`:
  - 42/0 (K1–K4, R1–R9, Verdrahtung).
  - Negativkontrolle mit altem Code (`own-echo`, `cursor-store`, `sync-service`, `durable-cursor` aus `8eac8270`, `I2_NEG=1`): **6 von 6** Schutzprüfungen rot.
- **B2.1a-Suite** (`self-echo-protection`): 36/0. Sie prüft jetzt ausdrücklich den **historischen Weg**: Ein temporärer Trigger nimmt neuen Einträgen die Kennung. E5 läuft über den Kennungsweg.
- **Nachbartests grün**: g0 34/0, i1 42/0, Vorgangsgruppen 12/0, Audit 28/0, Cursor-Sicherheit 120/0, a2 Echo/Neuaufbau, m6b3a, Verschlankung, Retention, r5b, r6f 233/0, purchase-inbox. TS-Gate grün.
- **Zwei-App-E2E** `test/e2e/i1-i2-change-identity.e2e.mjs`: echter Test-Primary (Port 3011) und Test-Client als zweites Gerät, isoliert.
  - Ergebnis: **48/0, 13/13 Schutzprüfungen grün**.
  - H: historischer Eintrag ohne Kennung.
  - S1: Rückstand 112 > 100, Kennung je Eintrag, eine Server-Zeile je Kennung, Protokoll 3, Echo ohne Markierung, kein Zurücksetzen von Stand/Fassung, PC2-Fassungsprüfung lehnt ab.
  - S2: verlorene Antwort und Neustart.
  - S3: Antwort ohne bzw. mit falscher Einzelbestätigung markiert nichts.
  - S4: gleiche Kennung, anderer Inhalt → 409, nichts überschrieben, Eintrag `synced = 2`.
  - S6: ältere Sicherung zurückgespielt (Testordner), verworfene Zeitlinie zurückgeholt, neue Arbeit ohne Konflikt.
  - Gesamt: keine Doppelzeilen. Isolation geprüft, Produktion unberührt.
- **E2E-Negativkontrolle**: Primary aus `ebf3ea72` (vor I1), `I2_ALT=1 LATAIF_E2E_MIXED_VERSION=1`: **10 von 13** Schutzprüfungen rot.
  - keine Kennungen;
  - Doppelzeile nach Neustart;
  - Antwort ohne/falsche Bestätigung markiert;
  - Konflikt überschreibt/legt an;
  - Inhalt doppelt.
- Die alten E2E-Binärdateien wurden danach durch die aktuellen ersetzt.
- **Nicht gelaufen**: die übrigen E2E-Suiten, auch `self-echo-b21a.e2e.mjs`.

### 10.5 Offen (unverändert, nicht Teil von I2)

- Alle Punkte aus 9.4.
- Die historischen Restlücken aus 10.3.
- F-B2-3: Fremde Einträge werden weiterhin wie bisher angewendet.
- G1/G2.

## 11. B2-G1.0: Transaktions- und Changelog-Inventar (Audit, Basis `8ff0eec4`)

Kein Produktivcode geändert. Werkzeuge:

- `test/b2-sync/g1-0-inventory.mjs`: Aufrufgraph über die TypeScript-Compiler-API (`tsconfig.app.json`, 17 092 Funktionsknoten, 34 564 Kanten).
- `docs/ai/b2-g1-0-inventar.md`: vollständige generierte Tabelle mit allen 181 Store-Aktionen, 68 Nicht-Store-Schreibern und 41 lokalen Changelog-Lücken.
- `test/b2-sync/g1-0-transaction-gaps.test.ts`: Verhaltensbelege. Ergebnis 11/0; 10 Befunde mit echtem Fehler mitten im Vorgang.

### 11.1 Methode und Grenzen

**Wurzeln** sind Funktionen ohne Aufrufer:

- Maskenhandler;
- `useEffect`;
- Ereignis-Handler;
- Startwege.

Nicht als Wurzel zählen:

- Store-Aktionen ohne Aufrufer (sie sind Klasse D);
- die Entwicklerseite `/admin/repair-flow-test`;
- Funktionen, die in `registerCommand` stehen.

Alle 139 Mutationsbefehle laufen durch die Mutationsmaschine (`begin → handler → commit`). Sie sind deshalb **A**, für PC2, Handy und Hausbefehle.

**Klammern** werden auf zwei Wegen erkannt:

- Eine Funktion ruft `beginLedgerTransaction` oder `BEGIN` auf.
- Eine Funktion ist ein Wrapper, der seinen Funktionsparameter innerhalb einer eigenen Transaktion aufruft. Die Erkennung läuft als Fixpunkt. Erfasst werden:
  - `runOnPrimary`;
  - `atomar`;
  - `amPrimary` in den Häusern für Agenten, Reparaturen und Agentenanteile;
  - `inOneTransaction`;
  - `offerAction`;
  - `mitBuchungswache`.

**Unterbäume:** Ein Unterbaum, der selbst eine Klammer öffnet, gilt für sich als atomar. Schreibvorgänge zählen nur für Sync-Tabellen und Nummernfolgen.

**Grenzen der Analyse:**

- Adapter-Dispatch wird nicht aufgelöst. Beispiel: `adapter.write` in `payment-method-change.ts`. Manuell geprüft: Dieser Weg läuft über `changePaymentMethodOnPrimary → runOnPrimary` und ist **A**.
- Dynamische Importe werden nicht aufgelöst.
- E ist eine lokale Prüfung über eine Ebene. Tabellenargumente, die als Variable übergeben werden, unterdrücken E.

**Wichtigste Feststellung zur Primary-Maske:** `useSharedWrites().ok(op, { local })` ruft am Primary `local()` **ohne** Transaktion auf (`shared-write.ts` `runSharedWrite`). Nur wenn `local` selbst ein `…OnPrimary` ist, ist der Weg geklammert. Wo `local` eine Store-Aktion direkt ruft, läuft der Vorgang am Primary ungeklammert. Derselbe Vorgang über den Fernbefehl ist dagegen geklammert.

### 11.2 Zählung

Untersucht wurden:

- 181 schreibende Store-Aktionen;
- 139 Mutationsbefehle (alle A);
- 68 Nicht-Store-Schreiber, die ohne Klammer erreichbar sind;
- 41 lokale Changelog-Lücken.

Für die 181 Store-Aktionen gilt nach manueller Korrektur folgende Zählung. Jede Aktion steht in genau einer Klasse.

| Klasse | Analyse | nach manueller Prüfung | Bedeutung |
|---|---|---|---|
| A | 79 | 80 | `createProduct` beim Umwandeln eines Auftrags liegt in der Klammer des Aufrufers |
| B | 16 | 17 | `allocateSkuOnCreate`: eine Nummernvergabe; eine Lücke kostet höchstens eine Nummer |
| C | 29 | 26 | davon 4 per Verhaltenstest belegt, 14 durch Code und Maske belegt, 8 unbestätigt (siehe 11.3) |
| D | 52 | 52 | im statischen Graph ohne Aufrufer; nicht als tot bewiesen, nicht gelöscht |
| E | 5 | 6 | `deleteTemplate` von C nach E verschoben, weil die Changelog-Lücke der schwerere Befund ist |

Die rund 95 Aktionen aus G0 (§8.3) sind die Teilmenge ohne eigene Klammer. Die meisten davon sind A, B oder D. Nur 26 sind C und 6 sind E.

### 11.3 Bestätigte Lücken

**Durch Verhaltenstest belegt** (`g1-0-transaction-gaps.test.ts`; ein Fehler wird mitten im Vorgang ausgelöst):

| # | Vorgang (Maske → Aktion) | Ohne Klammer | In Klammer |
|---|---|---|---|
| C1 | Rechnung: Zahlung löschen (`InvoiceDetail` → `invoiceStore.deletePayment`) | Die Zahlung ist gelöscht, aber der Storno im Hauptbuch ist gescheitert. Die Kasse bleibt stehen. Die Maske bekommt **keinen Fehler** (`safePost`), und der Teilstand steht bereits im Changelog. | **Auch hier ein Commit mit Teilstand**, siehe Hinweis unten. |
| C2 | Auftrag: Anzahlung (`OrderList` → `orderPaymentStore.addPayment`) | Die Anzahlung ist gespeichert und als erfolgreich gemeldet, aber ohne Hauptbuch. | Commit mit demselben Teilstand. |
| C3 | Kommission löschen (`ConsignmentDetail` → `deleteConsignment`) | Ein Fehler wird gemeldet, aber der Artikel steht bereits auf `in_stock`, während die Kommission weiter aktiv ist. Der Artikel ist damit doppelt verkaufbar. Der Teilstand steht im Changelog. | Rollback, sauber. |
| C4 | Ausgabenvorlage löschen, Fehler im 2. Schritt | Die Vorlage ist weg, aber die Ausgaben verweisen noch auf sie. | — |
| E1 | Ausgabenvorlage löschen, normaler Lauf | Die Ausgaben ändern sich ohne Changelog (Prod §8.4: 10 Ausgaben). | — |
| E2 | `getOrCreateOwnShopCustomerId` | Der Systemkunde „Own Shop“ entsteht ohne Changelog. Auf PC2, auf dem Server und nach einem Neuaufbau fehlt der Kunde, auf den Reparaturen zeigen. | — |

Hinweis zu C1/C2 in Klammer: sql.js bricht eine Transaktion bei einem gescheiterten Befehl nicht ab, und `safePost` verschluckt den Fehler. **Eine Klammer allein heilt diese Fälle deshalb nicht.** G1 muss Fehler innerhalb einer Transaktion weiterreichen.

**Durch Code und Maske belegt (C):** Diese Aktionen rufen die Store-Aktion direkt oder über `w.ok({ local })` auf, ohne `…OnPrimary`, und schreiben in mehrere Sync-Tabellen:

- `invoiceStore.deleteInvoice` (25 Schreibvorgänge);
- `orderPaymentStore.deletePayment`;
- `salesReturnStore.recordRefundPayment` und das darin liegende `approveReturn` (`InvoiceDetail:525`);
- `creditNoteStore.createCreditNote` und `creditNoteStore.deleteCreditNote`;
- `agentStore.markTransferSold` und `agentStore.markTransferReturned` (`TransferTable`);
- `consignmentStore.markReturned`;
- `customerStore.deleteCustomer`;
- `debtStore.deleteDebt`;
- `goldStore.deleteGoldPayable`;
- `offerStore.deleteOffer`;
- `productStore.deleteProduct` und `productStore.deleteProducts`;
- `repairStore.deleteRepair` (8 Tabellen, darunter `stock_lots`, `gold_payables` und `expenses`).

**Unbestätigt (C, nicht belegt):**

- `productStore.createProductWithMedia`, `editProductWithMedia`, `editProductTextDurably` und `onFullSuccess`: ein Medienpfad, der bewusst zweistufig ist, mit Kompensation über `rollbackProductRow` (B1-Vertrag). G1 braucht hier eine Gruppe nur um den DB-Teil.
- `productStore.updateProduct`: Die Kante von `SyncDuplicateGuard` aus ist nicht geklärt; das Zusammenführen selbst läuft über `mergeIntoExistingOnPrimary` und ist A.
- `authStore.initialize` und `authStore.login`: Sie lösen die Medienwiederherstellung nach dem Anmelden aus. Das ist ein Wartungsweg, kein fachlicher Vorgang.

**E, aus Transaktionen heraus aber ohne Changelog:**

- `repairStore.createCombinedRepairInvoice` → `getOrCreateRepairServiceProductId` (`products`, `categories`);
- `consignmentStore.recordSales` (`products`; `UPDATE` an Zeile 731, Prüfung offen);
- `insertProductRow` und `rollbackProductRow` (wahrscheinlich nachgetrackt in `onFullSuccess`; unbestätigt).

**Nicht-Store-Wege ohne Changelog (Wartung und Start), lokal als Lücke erkannt:**

- `runMigrations`;
- `migrateCategoriesToV2` und `migrateCategoriesToV3`;
- `backfillStockLots`;
- `reconcileProductQuantities`;
- `backfillConsumedProducts`;
- `backfillInvoiceNumberFinalized`;
- `classifyLegacyInvoiceLines`;
- `syncAllProductQuantities`;
- `cleanupOrphanedConsignmentReturnCN`;
- `updateDaysInStock`;
- der Zähler `agents.total_sales` (Ereignis `agent_transfer.sold`).

### 11.4 Betroffene Prozesse, Risiko, Priorität

| Prio | Bereich | Risiko |
|---|---|---|
| P1 | Zahlungen löschen (Rechnung, Auftrag), Anzahlung, Erstattung auszahlen, Retoure genehmigen, Gutschrift anlegen/löschen | Geld wird im Beleg, aber nicht im Hauptbuch geändert, und die Maske meldet Erfolg. Das ist ein Kassen- oder Bankfehler. |
| P1 | Rechnung löschen, Reparatur löschen | Teilweises Entfernen über Bestand, Lots, Gold und Ausgaben |
| P2 | Kommission löschen/zurückgeben, Agenten-Transfer verkauft/zurück | Doppelter Bestand bzw. falscher Status |
| P2 | Kunde, Schuld, Goldverbindlichkeit, Angebot, Artikel löschen | Verwaiste oder hängende Verweise |
| P2 | E1/E2, Systemartikel und Systemkunde | Andere Rechner und ein Neuaufbau sehen einen anderen Stand |
| P3 | Start, Migrationen, Wartung | Lokal korrigierte Zeilen reisen nicht mit |

### 11.5 Voraussetzungen vor G1

1. **`safePost` / `safeStep` innerhalb einer Transaktion:** Ein Fehler muss die äußere Transaktion zum Rollback führen. Er darf nicht verschluckt werden. Außerhalb einer Transaktion bleibt das Verhalten wie heute, bis jeder Aufrufer geklammert ist.
2. **Maskenanschluss:** Jede `w.ok({ local })`-Stelle mit einer direkten Store-Aktion bekommt ein `…OnPrimary` über `runOnPrimary`. Dieselbe Hausfunktion nutzt dann auch der Fernbefehl. Das ist der Weg aus 11.3, zuerst P1.
3. **E-Lücken schließen**, bevor G1 Gruppen bildet, sonst entstehen unvollständige Gruppen:
   - `deleteTemplate`: `trackUpdate` je Ausgabe;
   - Systemkunde und Systemartikel: `trackInsert`;
   - `agents.total_sales`.
4. **Wartung und Migration:** Pro Weg wird entschieden, ob er lokal bleibt und deshalb nicht in den Changelog gehört, oder ob er als vollständige Wartungsgruppe gemeldet wird. Wartung löscht nie Zeilen mit Kennung (§7.2 Punkt 5).
5. **D-Liste:** Für jede Aktion bestätigen, dass sie tot ist (auch keine Aufrufer über Tests oder dynamische Importe). Erst danach entfernen, in einem eigenen Schritt.

### 11.6 G1-Vertrag

- **Eine Gruppe pro äußerster Transaktion.** Die äußerste `beginLedgerTransaction` öffnet die Gruppe. Verschachtelte Transaktionen, auch über `atomar` oder `runOnPrimary` in einer Klammer, schreiben in dieselbe Gruppe.
- **Einzeländerungen** ohne Klammer bekommen eine eigene, vollständige Gruppe der Größe 1. Ziel nach 11.5 ist, dass es sie nicht mehr gibt.
- **Atomare Speicherung:** Änderung, Changelog-Zeile (mit `group_id`, Position und `change_id` aus I1) und Abschlussmarke der Gruppe werden in derselben SQL-Transaktion geschrieben. Ein Rollback hinterlässt keine Teilgruppe und keine offene Marke.
- **Keine Gruppenbildung nach zeitlicher Nähe.** Historische Zeilen werden nicht nachträglich gruppiert; sie bleiben Einzelgruppen nach dem I2-Vertrag.
- **Wartungs- und Wiederherstellungswege** bekommen eine eigene Art von Gruppe (`kind = maintenance`).
- **G0, I1 und I2 bleiben gültig:**
  - Kennung und Echo werden pro Zeile behandelt;
  - der Cursor bleibt gleich;
  - eine Gruppe wird erst nach ihrer Abschlussmarke gesendet.
- **Große Gruppen** tragen eine Anzahl und eine Prüfsumme. Damit kann G2 sie in mehreren Teilen übertragen, und der Empfänger wendet sie erst an, wenn alle Teile da sind.

### 11.7 Umsetzungsplan

**G1 (Primary, lokal):**

1. Schema:
   - `sync_changelog` bekommt `group_id` und `group_seq`;
   - neue Tabelle `sync_groups (id, kind, opened_at, closed_at, size, checksum)`;
   - Altzeilen bleiben `NULL` und gelten als Einzelgruppe.
2. In `posting.ts`, Tiefe 0→1: Gruppe öffnen. Tiefe 1→0 beim Commit: Gruppe schließen (Größe, Prüfsumme). Beim Rollback verschwindet die Gruppe mit der SQL-Transaktion.
3. `trackChange` und die anderen Track-Funktionen lesen die offene Gruppe. Ohne offene Gruppe entsteht eine Einzelgruppe.
4. Die Voraussetzungen aus 11.5 Punkt 1–3 umsetzen, nach Priorität aus 11.4, jeweils mit Verhaltenstest. Die Tests in `g1-0-transaction-gaps.test.ts` drehen sich dabei auf den SOLL-Zustand.
5. Push sendet nur geschlossene Gruppen.

**Abnahme G1:**

- Für jede C-Aktion aus 11.3 ein Rollback-Test ohne Rest.
- Ein Gruppen-Test für verschachtelte Klammern.
- I1/I2-Suite grün.
- Zwei-App-E2E.

**G2 (Server und Empfänger):**

1. Der Server nimmt eine Gruppe ganz oder gar nicht an, mit Größe und Prüfsumme sowie Teilübertragung.
2. Pull liefert Gruppen zusammenhängend.
3. Der Empfänger wendet eine Gruppe in einer Transaktion an. Eine unvollständige Gruppe wartet.
4. Der I2-Cursor geht nur über abgeschlossene Gruppen weiter.

**Abnahme G2:**

- Abbruch mitten in einer Gruppe, auf beiden Seiten.
- Neuaufbau aus dem Server-Log.

### 11.8 Offen (unverändert)

- Alle Punkte aus 9.4. Davon gelten die Ausgabenvorlage und F-B2-5 jetzt als belegt (E1).
- 10.3 und 10.5.
- F-B2-3.
- Das Laufzeit-Inventar ist mit diesem Schritt **erledigt**. Es bleibt ein Werkzeug für den Abgleich vor G1.

## 12. Release B (v0.8.131): Transaktions- und Changelog-Lücken geschlossen

Scope: §11.3 bis §11.5, ohne G1/G2. Keine neue Architektur; genutzt werden die vorhandenen Mechanismen `runOnPrimary` und `beginLedgerTransaction`.

### 12.1 Umsetzung

- **Pflichtbuchungen.** `ledgerPostOrLog` und `rethrowInLedgerTx` in `posting.ts`:
  - In einer offenen Transaktion wird ein Fehler weitergereicht, die äußere Klammer rollt alles zurück.
  - Außerhalb einer Transaktion bleibt es beim Protokollieren, wie bisher.
  - Alle 11 `safePost` in Stores und `card-fee-booking` delegieren jetzt dorthin.
  - Dazu die verschluckenden `catch`-Blöcke in `salesReturnStore` (`repostCreditNote`, COGS, Kartengebühr-Rückbuchung, Gutschrift-Neubuchung) und `creditNoteStore` (`postCreditNote`).
  - `backfill.ts` `safeStep` ist ein Wartungsweg und bleibt unverändert.
- **Maskenanschluss** (`src/core/data/store-actions-on-primary.ts`, je Vorgang `…OnPrimary` über `runOnPrimary`):

| Funktion | Masken |
|---|---|
| `deleteInvoicePaymentOnPrimary` | InvoiceDetail |
| `deleteInvoiceOnPrimary` | InvoiceDetail |
| `recordRefundPaymentOnPrimary` (einschließlich `approveReturn` und `createCreditNote`) | InvoiceDetail |
| `addOrderPaymentOnPrimary` | OrderDetail, OrderList |
| `deleteOrderPaymentOnPrimary` | OrderDetail |
| `deleteCreditNoteOnPrimary` | CreditNoteDetail |
| `deleteRepairOnPrimary` | RepairDetail |
| `deleteConsignmentOnPrimary` | ConsignmentDetail |

  Fernbefehle und Hausfolgen bleiben unverändert; sie waren schon geklammert.
- **Changelog:**
  - `deleteTemplate` läuft in einer eigenen Klammer und schreibt `trackUpdate` je betroffener Ausgabe.
  - Der Systemkunde wird mit `trackInsert` geschrieben.
  - Der Systemartikel wird mit `trackProductRow` geschrieben. `categories` ist keine Sync-Tabelle.
  - Der Verkaufszähler der Agenten wird mit `trackChange('agents')` geschrieben.

### 12.2 Nachweise

- `test/b2-sync/g1-0-transaction-gaps.test.ts` prüft jetzt den Soll-Zustand. Für jeden Vorgang werden Geschäftsdaten, Hauptbuch und Changelog gemeinsam geprüft: einmal mit Fehler mitten im Vorgang (nichts bleibt, die Maske sieht das Nein) und einmal im Erfolgsfall. Der Ist-Zustand vor dem Fix ist in `d353a21e` belegt.
- `test/e2e/release-b-final.e2e.mjs`: echte isolierte App.
  - Zahlung löschen.
  - Anzahlung mit Hauptbuchfehler mitten im Vorgang (Test-Trigger).
  - Anzahlung erfolgreich buchen und wieder löschen.
  - Kommission löschen.
  - Datei nach dem Beenden.
- Ergebnis Abschluss-E2E: 11/0 (Fehlerfall B1 zeigt an der Maske „a ledger posting failed inside this action — the whole action is undone“).
- Mobile-Smoke: `mobile-multi-image` 47/0 (drei Fotos, genau ein Upload, drei verschiedene Medien, ein Titelbild) und `mobile-item-edit` 74/0 (Bearbeitung, Galerie unverändert).
- Betroffene Pins: 187 + 13 Dateien. Drei Pins wurden angepasst: zwei statische Verdrahtungs-Pins (r4c-Matrix `anschluss`, r6b OrderList) und list-nav V8. agent-handoff K3 ist mit derselben Wächter-Meldung grün. TS-Gate 0.
- Hinweis Build: Ein E2E-Build ohne Änderung an `main.rs` kann das Programm stehen lassen (nur `lataif_lib` neu). Für den Abschluss-E2E wurde neu gelinkt; die exe-Zeit wurde geprüft.

### 12.3 Offen (unverändert)

- G1/G2.
- F-B2-4 (22 Tabellen ohne Fassung).
- Die D-Liste (52 Aktionen).
- Historische Recovery-Abweichungen (10.3).
- Fehlende Mediendateien.
- Sync-Pause (8.6).
- Performance.
- Aus 11.3 nicht im Scope von Release B:
  - unbestätigte C-Aktionen (Medienpfade, `updateProduct`, `authStore`);
  - weitere C-Löschwege (Kunde, Schuld, Goldverbindlichkeit, Angebot, Artikel, Agenten-Transfer, Kommissionsrückgabe);
  - Start- und Migrationswege ohne Changelog;
  - `recordSales`.

### 12.4 Produktionsabschluss v0.8.131 (10.12.2026)

- **App geschlossen:** Der Owner hat die Produktions-App normal geschlossen. PC2 bleibt aus.
- **Sicherung `2026-12-10_vor-v0.8.131`:**
  - Ablage auf E: (`E:\LATAIF\Manual-Backups`) und F: (`F:\LATAIF-Backups`), je 2623 Dateien, mit gleichem Manifest.
  - Beide Sicherungen geprüft (`pruefen` ok), beide Datenbanken `integrity_check` ok.
- **Installation:**
  - Nur das öffentliche, signierte Setup (SHA-256 `61aed8d4…`, byte-gleich mit dem Download).
  - Installer mit `/S /UPDATE`, ExitCode 0, App 0.8.131 in `E:\LATAIF\App`.
  - Die Datenbanken nach der Installation sind byte-gleich mit der Sicherung.
- **Erststart** durch den Owner. Danach nur lesender Vergleich mit der Sicherung (`nach-install-0131`), 24/0:
  - Beide Datenbanken heil.
  - Schema: genau `sync_changelog.change_id` und `echo_pending` neu; der Server hat `record_revision`, `operation_id` und `protocol_version`, jeweils mit Kennungsindex.
  - Die 7830 historischen Changelog-Zeilen bleiben ohne nachträgliche Kennung.
  - Keine fachliche Zeile neu, weg oder geändert.
  - Hauptbuch: Kontensalden gleich und ausgeglichen.
  - Medien: 2048 Dateien, gleich wie in der Sicherung, keine Migration.
  - Kein Wartungslauf.
  - Sync: Ausgangskorb leer, Cursor 7887 = Server-Ende.
  - Keine historische Bereinigung (Changelog, Audit, Server-Changelog byte-gleich).
- **Mobile:** Kurzprüfung mit dem Owner, ohne Buchung. Anmeldung, Suche und Artikel mit Fotos funktionieren.
- **Offen** wie in 11.8 und 12.3, unverändert.
- **Sicherung `2026-12-10_nach-v0.8.131`:**
  - Erstellt bei regulär geschlossener App.
  - Ablage auf E: und F:, je 2623 Dateien, Manifest byte-gleich.
  - Beide Sicherungen geprüft (`pruefen` ok), beide Datenbanken `integrity_check` ok.
  - Diese Sicherung ist der Ausgangsstand nach Release B.

## 13. v0.8.132: Correct VAT und die übrigen Transaktionslücken

Scope: Correct VAT (siehe `docs/ai/correct-vat.md`) und aus §11.3 / §12.3 genau die C-Löschwege Kunde, Schuld,
Goldverbindlichkeit, Angebot, Artikel sowie die Agenten-Transfers. Kein G1/G2, keine neue Architektur.

### 13.1 Umsetzung

- **Maskenanschluss** in `src/core/data/store-actions-on-primary.ts` (dasselbe Muster wie §12.1, `runOnPrimary`):

| Funktion | Masken |
|---|---|
| `deleteCustomerOnPrimary` | CustomerDetail |
| `deleteDebtOnPrimary` | DebtsPage |
| `deleteGoldPayableOnPrimary` | OrderDetail (Goldverbindlichkeit) |
| `deleteOfferOnPrimary` | OfferDetail, OfferList |
| `deleteProductOnPrimary` | ProductDetail, SettingsPage (Duplikate, einzeln und „alle außer Master") |
| `deleteProductsOnPrimary` | WatchList (Mehrfachauswahl) |
| `markTransferSoldOnPrimary`, `markTransferReturnedOnPrimary` | TransferTable, TransferDetail (lokaler Zweig von `w.ok`) |

- Die Store-Aktionen bleiben die eine Hausfolge: Prüfungen, Löschregeln, Rechte, Changelog und Pflichtbuchungen
  (`ledgerPostOrLog`, z. B. Darlehensstorno) unverändert. Ein Fehler mitten im Vorgang rollt alles zurück, die Maske
  zeigt das Nein. Fernbefehle der Transfers waren schon geklammert und bleiben unverändert. Die Löschwege sind
  Primary-only (`blockDeleteOnClient`) wie bisher.
- **Start- und Migrationswege (§11.3 „Nicht-Store-Wege"): Entscheidung nach §11.5 Punkt 4 — bleiben lokal, kein
  Changelog.** Sie laufen bei jedem Start auf der Datenbank des Primary, sind deterministisch aus dem Bestand
  abgeleitet und laufen nach einem Neuaufbau erneut; PC2 hat keine eigene Geschäftsdatenbank mehr. Der einzige
  synchronisierungspflichtige Fall (Agentenzähler `total_sales`) ist seit §12.1 geschlossen. Keine Codeänderung.

### 13.2 Nachweise

- `test/b2-sync/g1-0-transaction-gaps.test.ts` 37/0: je Weg Fehler mitten im Vorgang (nichts bleibt: Geschäftsdaten,
  Hauptbuch, Changelog; Nein an der Maske) und Erfolg (vollständig, im Changelog); Löschregeln unverändert
  (verknüpfter Artikel bleibt gesperrt).
- Correct VAT: `test/correct-vat` 54/0 (neu V12: VAT-Export führt die berichtigte Aufteilung, Kommissionsdaten unberührt;
  Periodensperren V7, Agentenanteil V8). Zwei-App-E2E mit sauberem PC2-Testprofil 15/0, keine doppelte Rechnung beim
  Save-Retry.
- Pins/Nachbarn angepasst und grün (r4c 454/0, list-nav, f9, old-stock, b1-foundation, sku-improvements). E2E:
  agent-i-collected 95/0 (alter PC2 ohne Steuerart → Nein), r5d 108/0, r6e 395/0, stock-lot-ui 55/4 (F-132-3),
  Mobile multi-image 47/0, item-edit 74/0. TS-Gate 0.

### 13.3 Neue Befunde (nur dokumentiert, nicht behoben)

- **F-132-1 `trackChange` verschluckt einen Fehler beim Schreiben der Changelog-Zeile** (`sync-service.ts`,
  `trackFailures++` und Warnung). Auch in einer Klammer bleibt die fachliche Änderung dann ohne Changelog. Gehört zu G1
  (Gruppe = Änderung + Changelog atomar).
- **F-132-2 Test-PC2 legt offene Speichervorgänge unter dem echten `%LOCALAPPDATA%\com.lataif.app.e2e.client`** ab
  (Tauri `AppLocalData` folgt nicht der Umgebungsvariable). Ein Rest aus einem früheren Lauf löst „An earlier save of
  this kind" aus. Der Correct-VAT-E2E räumt genau diesen Test-Ordner beim Start; ältere E2E nicht.
- **F-132-4 Mobile: bei einem Artikel mit mehreren Fotos lassen sich die weiteren Fotos nicht ansehen** (Owner,
  Produktionsprüfung 10.12.). Keine Regression von v0.8.132: seit v0.8.131 keine Änderung an Mobile, Server oder Medien.
  Ob es vorher anders war, ist offen. Präzisiert (Owner): alle Fotos erscheinen als Vorschaubilder, aber keines ist
  antippbar. Ursache: die Kacheln der Detailansicht (`mobile_page.rs`, `#pdGallery`) waren rein anzeigend. **Behoben
  für v0.8.133:** jede Kachel ist antippbar, ihr Bild wird das große Hauptbild (Auswahl markiert, der letzte
  Tipp gewinnt). Upload, Medien und Sync unverändert. Nachweis `mobile-item-edit` 78/0 (4 neue F-132-4-Prüfungen).
- **F-132-5 Anzeige-Konvention im Correct-VAT-Fenster** (`InvoiceDetail.tsx`): Zeilenname ohne Beschreibung als
  `[brand, name].join` statt über den gemeinsamen Anzeigenamen; Pin `test/display-name` 54/1. Kosmetisch, in v0.8.132
  enthalten. **Behoben für v0.8.133:** `productDisplayName` (display-name 55/0, correct-vat 54/0).
- **F-132-3 `test/e2e/stock-lot-ui.e2e.mjs` veraltet (Stand 23.09.):** 4 Prüfungen scheitern unabhängig von v0.8.132
  (Altzeile `legacy_stock`, „Undo" der Umwandlung, Transfer löschen) — der Test bestätigt Rückfragen noch als natives
  `window.confirm`, seit 28.09. kommt der App-Dialog. Die übrigen 55 Prüfungen (inkl. Umwandlung mit Steuerart) grün.

### 13.4 Offen (unverändert)

- Wie §12.3, ohne die hier geschlossenen Löschwege und Agenten-Transfers. Weiter offen: Kommissionsrückgabe
  (`consignmentStore.markReturned`), `recordSales`, unbestätigte C-Aktionen (Medienpfade, `updateProduct`, `authStore`).

### 13.5 Produktionsabschluss v0.8.132 (10.12.2026)

- **Veröffentlicht:** origin/main FF d9831309..ad94b6b9, annotierter Tag `v0.8.132` (9f7ac232) → ad94b6b9, GitHub
  Release Public Latest. Setup SHA-256 `d63e1225…` (18 079 898 B), Signatur 6C3EE2144C0C6F91 gültig, Endpunkt 200 ohne BOM.
  F-132-3 vor dem Veröffentlichen als Altfehler bestätigt (Codepfade seit v0.8.131 unverändert); F-132-1 bestand schon
  bei d9831309, offen für G1/G2.
- **Sicherung `2026-12-10_vor-v0.8.132`:** App regulär geschlossen, E: und F: je 2629 Dateien, Manifest gleich, beide
  geprüft, beide Datenbanken `integrity_check` ok.
- **Installation:** nur das öffentliche Setup (byte-gleich), `/S /UPDATE`, ExitCode 0, App 0.8.132 in `E:\LATAIF\App`,
  Datenbanken danach byte-gleich mit der Sicherung.
- **Erststart** durch den Owner, danach nur lesender Vergleich (`nach-install-0132`) 22/24. Die 2 Abweichungen sind die 2
  bei der Sicherung noch offenen Artikeländerungen (Changelog 7897/7898), die der Erststart zugestellt hat: `synced` 0→1,
  am Server mit derselben Kennung (7954/7955), Cursor 7955 = Server-Ende, Ausgangskorb leer. Sonst: Datenbanken heil, kein
  neues Schema, keine fachliche Zeile neu/weg, Hauptbuch gleich und ausgeglichen, Medien gleich, kein Wartungslauf.
- **Oberfläche:** Correct VAT mit dem Owner geprüft (Knopf, Steuerart je Zeile, Grund; ohne Speichern). Mobile: Anmeldung,
  Suche, Artikel ok; weitere Fotos nicht ansehbar → F-132-4.
- **PC2** bleibt aus und muss vor dem nächsten Einsatz auf 0.8.132.
- **Sicherung `2026-12-10_nach-v0.8.132`:** E: und F: je 2629 Dateien, Manifest gleich, beide geprüft, Datenbanken ok.
  Ausgangsstand nach v0.8.132.
- **Offen** unverändert: §13.3 (F-132-1..4), §13.4, G1/G2.

### 13.6 v0.8.133

- Nur F-132-4 (Mobile-Fotos antippbar, `mobile_page.rs`) und F-132-5 (Anzeigename im Correct-VAT-Fenster). Keine Änderung an
  VAT-Berechnung, Buchhaltung, Upload, Medien oder Sync, kein Schema. Offen unverändert: F-132-1..3, §13.4, G1/G2.

### 13.7 Produktionsabschluss v0.8.133 (10.12.2026)

- **Veröffentlicht:** origin/main FF 7141f773..84c36f80, annotierter Tag `v0.8.133` (a4456a19) → 84c36f80, GitHub Release
  Public Latest. Setup SHA-256 `016797d6…` (18 076 491 B), Signatur 6C3EE2144C0C6F91 gültig, Endpunkt 200 ohne BOM,
  öffentliche Dateien byte-gleich mit dem Staging.
- **Sicherung `2026-12-10_vor-v0.8.133`:** App geschlossen, E: und F: je 2629 Dateien, Manifest gleich, geprüft, Datenbanken ok.
- **Installation:** nur das öffentliche Setup, `/S /UPDATE`, ExitCode 0, App 0.8.133, Datenbanken danach = Sicherung.
- **Erststart** durch den Owner, lesender Vergleich `nach-install-0133` 24/0: Datenbanken heil, kein neues Schema, keine
  fachliche Zeile neu/weg, Hauptbuch gleich und ausgeglichen, Medien gleich, kein Wartungslauf, Ausgangskorb leer, Cursor
  7955 = Server-Ende.
- **Oberfläche** mit dem Owner: Mobile-Fotogalerie (Antippen zeigt das Bild groß) und Correct-VAT-Anzeige ok, ohne Speichern.
- **Sicherung `2026-12-10_nach-v0.8.133`:** E: und F: je 2629 Dateien, Manifest gleich, geprüft. Ausgangsstand nach v0.8.133.
- **PC2** bleibt aus, muss vor dem nächsten Einsatz auf 0.8.133.
- **Ab jetzt (Owner):** kleine Korrekturen lokal sammeln; Versionserhöhung und Release-Build nur mit ausdrücklicher
  Freigabe, ein separates Release nur bei kritischen Fehlern.
- **Offen** unverändert: F-132-1..3, §13.4, G1/G2.

## 14. Additional Costs & Item History (11.12.2026, lokal, nicht released)

- Kanonisch: docs/ai/item-costs.md. Zusatzkosten nur als Ausgabe (Einkaufspreis/Los/Margin-VAT unverändert), neue primary-only
  Tabelle item_cost_entries, Befehl item_costs.change (ADMIN/MANAGER) + Auskunft item_costs.product.get, PC2 über den Primary.
- E1: eigene Reparaturen ab Stichtag settings repairs.own_cost_expense_since als Aufwand (RepairCosts); Historie unverändert.
- Branch feature/item-costs (desktop-b1), kein Bump, kein Push, kein Release.
- **Recovery-Befund (offen):** Backup/Restore der `lataif.db` enthält `item_cost_entries` (sicher). Eine Wiederherstellung
  ausschließlich über den Sync-Server verliert sie — wie alle Primary-only-Tabellen (`cost_corrections`, `purchase_edits`,
  `vat_filings` …): Ausgaben, Zahlungen und Hauptbuch bleiben, Artikelzuordnungen und Arbeiten ohne Kosten fehlen. Nicht behoben;
  die spätere Recovery-Überarbeitung muss die Primary-only-Tabellen ausdrücklich einbeziehen (Details: docs/ai/item-costs.md).

## 15. Datenintegrität & Recovery (11.12.2026, lokal, nicht released)

Branch feature/item-costs (desktop-b1), auf Additional Costs (b32c996f). Kein Bump, kein Push, kein Release.

### 15.1 F-132-1 Changelog-Fehlersicherheit (e144e9cc)
- `trackChange` verschluckt keinen Fehler mehr. In einer Transaktion: rollback-only und Fehler → vollständiger Rollback von
  Daten, Hauptbuch und Changelog, auch wenn ein Aufrufer den Fehler fängt. Ohne Transaktion: Fehler `SYNC_TRACK_FAILED` an den
  Aufrufer (keine falsche Erfolgsmeldung).
- Hauptbuch-Tracking (`trackLedgerEntries`) schluckt nicht mehr und liegt bei Einzelbuchungen vor dem COMMIT.
- Unverändert: ohne eingerichteten Abgleich bzw. im Client-Modus kein Eintrag und kein Fehler; Start-/Migrationswege (§13.1).
- Meldung beim Fehlschlag: `SYNC_TRACK_FAILED: a sync change-log entry could not be written …` (f44c7fea, bestehender Wortlaut).
- **Grenze:** ein ungeklammerter Einzelschritt (ohne Transaktion) ist beim Fehlschlag schon geschrieben; er meldet den Fehler,
  rollt aber nicht zurück. Die bekannten Hausfolgen laufen seit Release B in Transaktionen. **Geschlossen in §15.5 Punkt 1.**

### 15.2 G1/G2 Vorgangsgruppen (927c3b02)
- Lokal: `sync_changelog.group_id/group_seq/group_size`. Eine Gruppe je äußerster Transaktion (verschachtelte Ebenen gehören
  dazu); Abschluss beim Verlassen der äußersten Ebene vor dem SQL-COMMIT, zählt nach (fehlt ein Eintrag → Rollback). Ohne
  Transaktion vollständige Einzelgruppen. Historische Einträge bleiben ungruppiert (keine nachträgliche Gruppierung).
- Push: Gruppenangaben mit; Teil ≤100 je Lauf, Rumpfgrenze unverändert. Antwort `staged` → lokal `synced = 3` (wartet, nie
  gelöscht); `committed`/`duplicate` eines Teils → die ganze Gruppe erledigt. Verlorene Antwort/Neustart: idempotente
  Wiederholung (Kennung). Zu großer Eintrag oder Kennungskonflikt hält die ganze Gruppe und jede spätere Gruppe derselben
  Datensätze fest (`synced = 2`, `syncGroupStatus()`).
- Server (Migration v22): Teile von Gruppen > 1 dauerhaft in `sync_group_staging`; vollständig (Anzahl = Größe, Positionen
  lückenlos) → in EINER Transaktion zusammenhängend in den Log. Gruppenangaben werden geprüft (400 `SYNC_GROUP_INVALID`).
  Pull-Fenster endet nie mitten in einer Gruppe. `stalled_groups` (> 24 h unvollständig) in der Pull-Antwort; Staging wird nie
  automatisch gelöscht. Einzelgruppen und Einträge ohne Gruppe gehen wie bisher direkt in den Log.
- Empfänger: Gruppe per SAVEPOINT ganz oder gar nicht; vergiftetes Mitglied → ganze Gruppe in die Quarantäne
  (`SYNC_GROUP_MEMBER_QUARANTINED`), unvollständig angekommene Gruppe → `SYNC_GROUP_INCOMPLETE`. I1/I2 (Kennung, Idempotenz,
  Eigenecho) und Fassungsschutz unverändert.
- **Abweichung vom Vertrag §11.6:** (Prüfsumme nachgezogen in §15.5) keine eigene Art `maintenance` (begründet §15.5 Punkt 4) — Anzahl, lückenlose Positionen und
  eindeutige Kennungen tragen die Vollständigkeit. Festgehaltene Gruppen werden nicht automatisch aufgelöst (sichtbar, manuell).

### 15.3 Recovery der Primary-only-Tabellen (0c602ba2)
- Gespiegelt (10): vat_filings, item_participations, item_partner_movements, purchase_edits, cost_corrections,
  supplier_credit_refunds, customer_credit_refunds, customer_credit_offsets, agent_share_movements, item_cost_entries.
  Manifest 60 → 70 Tabellen. Liste: `src/core/sync/primary-mirror.ts` (Drift-Gate liest sie).
- Weg: Trigger je Tabelle/Operation markieren die Zeile in `sync_mirror_dirty` (dieselbe Anweisung wie die Änderung, jeder
  Schreiber, auch künftige). Beim äußersten Commit werden die Markierungen Einträge der Vorgangsgruppe (Schnappschuss, neue
  Kennung) — atomar mit Daten und Hauptbuch. Ohne Transaktion: Nachtrag beim nächsten Push als Einzelgruppe. Bestand einmal je
  Tabelle als Schnappschuss (`sync_mirror_baseline`), keine erfundene Historie. Anwenden = Upsert, keine Hausfolge, keine
  Buchung wird erneut ausgeführt; Markierungen aus dem Pull-Anwenden werden verworfen (kein Echo-Kreislauf).
- Beleg: isolierter Wiederaufbau einer leeren DB nur aus dem Server-Log — Primary-only-Tabellen, Ausgaben, Hauptbuch, Einkauf,
  Lose identisch, keine Doppelbuchung, VAT-Periodensperre wirkt (test/b2-sync/r1-primary-mirror-recovery.test.ts).
- **Grenzen:**
  - `product_models`, `agent_transfer_collection`: Schlüssel nicht `id` (der Sync-Vertrag kennt nur `id`) → weiter nur in der
    vollständigen Sicherung. tax_payments: Entscheidung R6D „Sync nicht erforderlich“ bleibt → nur Sicherung. Altgold-Handel (scrap_trades, scrap_trade_lines, scrap_trade_payments): Bildspalten
    (images_purchase/images_sale) reisen nach der Medienregel nicht über den Legacy-Abgleich → nur Sicherung. Ebenso technische Tabellen (bulk_lot_sequences, document_sequences, mobile_upload_receipts …).
  - Ein Wiederaufbau nur aus dem Server braucht weiterhin die ausdrückliche Entscheidung (Stand 0 für diesen Server); ohne sie
    meldet der Pull `recovery-required` (Schutz unverändert, keine Bedienoberfläche dafür).
  - Server-Log enthält diese Geldbelege jetzt ebenfalls (gleiche Mandantentrennung und Rechte wie alle Log-Tabellen; PC2 liest
    den Legacy-Log nicht).
  - Die vollständige Sicherung/Wiederherstellung (`lataif.db`) bleibt unverändert der primäre Weg.

### 15.4 Original-Worktree (Befund 11.12.2026)
- Die 18 nicht committeten Änderungen in `E:\software\lataif\desktop` sind vollständig in origin/main 6366ddf3 enthalten bzw.
  dort weiterentwickelt (lifecycle-commands: `acknowledgeVatShortfall`; InvoiceCreate-Hinweis auch auf main entfernt).
- Nicht in main, getrennt aufzubewahren: docs/ai/audits/mixed-invoice-e1-e13.md, docs/ai/audits/mixed-invoice-implementation-plan.md,
  docs/previews/mixed-invoice-preview.html. Beide Stashes geschützt; der Worktree wurde nicht bereinigt, zurückgesetzt oder aktualisiert.

### 15.5 Vertragsabschluss (7b8e7105, lokal, nicht released)

1. **Ungeklammerte Einzelschritte** (Inventar §11: Klasse B und die restlichen C-Wege `markReturned`, `recordSales`, Medienpfade,
   `updateProduct`, `authStore`) — zentral in `trackChange`: scheitert der Eintrag außerhalb einer Transaktion, entsteht eine
   dauerhafte Nachtrags-Marke (`sync_mirror_dirty`). Der nächste Lauf trägt den dann aktuellen Stand nach (Zeile da → insert/update,
   weg → delete; angelegt und wieder gelöscht → nichts). Der Aufrufer sieht weiter `SYNC_TRACK_FAILED` (kein falscher Erfolg).
   Grenze: ist die Datenbank gar nicht beschreibbar (auch die Marke scheitert), bleibt nur die Fehlermeldung.
2. **Gruppenprüfsumme** SHA-256 über die kanonische Form v1 (`src/core/sync/group-checksum.ts` = `routes.rs` `group_checksum`,
   gemeinsamer Vektor). Beim Abschluss in derselben Transaktion (`sync_changelog.group_checksum`, nur Größe > 1). Primary prüft vor
   dem Senden (verändert → festgehalten). Server (v22 erweitert, unveröffentlicht): Pflicht bei Größe > 1, alle Teile dieselbe,
   Wiederholung nur unverändert, beim Abschluss über das Staging nachgerechnet — sonst nichts im Log. Log speichert sie, Pull liefert
   sie, Empfänger prüft → `SYNC_GROUP_CHECKSUM_MISMATCH` (ganze Gruppe Quarantäne).
3. **Keine Umgehung:** jede Push-Runde hält auch später entstandene Gruppen fest, die einen Datensatz einer festgehaltenen berühren
   (transitiv). Eine Folgegruppe überholt keine unvollständige (Auswahl nach id). Cursor = Server-Ende; Neuaufbau zeigt weder die
   festgehaltene noch eine abhängige Gruppe.
4. **Gruppenart `maintenance`: nicht umgesetzt (für den Sicherheitsvertrag nicht nötig).** Kein Start-/Wartungsweg schreibt
   Changelog (§13.1). Schnappschuss und Nachtrag sind vollständige Einzelgruppen je Datensatz mit vollem Zeilenstand, idempotent.
   Server und Empfänger prüfen jede Gruppe gleich (Vollständigkeit, Prüfsumme, Atomarität); eine Art änderte keine Prüfung. Wird
   ein Wartungsweg meldepflichtig, kommt die Art mit ihm.
5. **Recovery-Schnappschuss:** vollständig (alle 10 Tabellen), einmalig, übersteht Netzabbruch und verlorene Antwort ohne Doppel.
   Neu: `delete` auch für die 10 Tabellen (Vertrag 70/54/49), sonst lebte eine Löschung außerhalb der App beim Neuaufbau wieder auf.
6. **Echter Push/Pull:** `test/e2e/b2-group-sync.e2e.mjs` 18/0 — echte App, eingebauter Rust-Server, HTTP, Dateien: Gruppe mit 250
   Einträgen, harter Abbruch mit Teilen im Staging (nichts im Log), Neustart, Gruppe einmal und zusammenhängend mit Prüfsumme,
   Staging leer; veränderte Gruppe bleibt am Primary; fremde Gruppe (120) ganz angewandt, falsche Prüfsumme → Quarantäne;
   Cursor auf der Platte = Server-Ende; Neustart ohne Doppel.

Nachweise: `test/b2-sync/g3-contract-closeout.test.ts` 31/0, alle b2-sync grün, cargo (b2_g2 inkl. Prüfsumme) grün, Pins mit Abgleich
125: 121 grün, 4 = bestätigte Altfehler. **Offen (unverändert):** ausgeschlossene Recovery-Tabellen (product_models,
agent_transfer_collection, tax_payments, Altgold-Handel), Neuaufbau nur über Cursor 0 ohne Bedienung, die 8 bestätigten Altfehler.

### 15.6 Doppelte Ausführung nach SYNC_TRACK_FAILED (Inventar §11, nach §12/§13/§15.5)

Frage: Welche erreichbaren Vorgänge sind trotz SYNC_TRACK_FAILED schon gespeichert und laufen bei einem erneuten Versuch doppelt?
Nur ungeklammerte Wege (alle übrigen rollen vollständig zurück). Doppelt werden kann nur eine **Neuanlage**:

| Weg (Inventar) | Risiko | Maßnahme |
|---|---|---|
| `customerStore.createCustomer` über QuickCustomerModal ("Create & Select", Klasse B) | zweiter Kunde | **abgesichert:** `runOnPrimary` (wie customer-save.ts) — Fehler → Kunde nicht angelegt |
| `productStore.createProductWithMedia`, frische Anlage (Artikelmaske, Mobile-Upload, Modelle) | zweiter Artikel | **abgesichert:** scheitert `recordDurableInsert`, nimmt die vorhandene Rücknahme `rollbackProductRow` Zeile, Jobs, Changelog, Audit zurück → `product_save_failed` |
| Änderungen (`updateCustomer`, `updateConsignmentPayoutModel`, `editProduct…`, `updateProduct`, `markReturned`) | keines: Wiederholung setzt denselben Stand | Nachtrags-Marke (§15.5) |
| Löschungen (Agent, Dokument, Mitarbeiter, Metall, Partner, Partner-Buchung, Lieferant, Aufgabe) | keines: Wiederholung findet nichts mehr | Nachtrags-Marke (§15.5) |
| `allocateSkuOnCreate`, `authStore` (Wartung) | höchstens eine Nummernlücke | unverändert |

Alle übrigen Neuanlagen laufen über Häuser/Fernbefehle in Transaktionen (Klasse A). Nachweise: g3-contract-closeout 33/0
(Schnellanlage: Fehler → kein Kunde, Retry genau einer), insert-durability 30/30 (Artikel: Fehler → nichts bleibt, Retry genau einer),
r5d 257/0 (Pin nachgezogen).

### 15.7 FINAL RECOVERY COVERAGE — die übrigen 6 Primary-only-Tabellen (schließt die Ausnahmen aus §15.3/§15.5)

Gespiegelt wie die 10 Tabellen aus §15.3 (Trigger → `sync_mirror_dirty` → Eintrag der Vorgangsgruppe beim äußersten Commit; ohne
Transaktion Nachtrag als Einzelgruppe; Bestand einmal als Schnappschuss; insert/update/delete): `tax_payments`, `product_models`,
`agent_transfer_collection`, `scrap_trades`, `scrap_trade_lines`, `scrap_trade_payments`. Vertrag 76 Tabellen, 76/60/55.

- **Abweichende Schlüssel:** der Vertrag nennt je Tabelle `record_id_field` (`product_id`, `transfer_id`, sonst `id`). Trigger,
  Schnappschuss, `trackChange` (Zeile lesen), Einspielen (Upsert/Delete) und Server-Vertrag (Rust `TableContract.key`) nutzen sie.
  Der Server speichert ohnehin nur `record_id`; kein Schlüssel wird umgeschrieben.
- **Keine Bilddaten:** `images_purchase`/`images_sale` (Kopf + Positionen) stehen in `CHANGELOG_OMIT` (reisen nie) und NICHT im
  Vertrag — ein Eintrag mit Bildspalte wird abgewiesen. Beim Einspielen bleiben vorhandene Spalten unberührt; die Fotos sind Medien
  (`media_links`, eigener Weg) und werden nicht angefasst.
- **Altgold vollständig:** Kopf, Positionen, Zahlungen eines Vorgangs (`inOneTransaction`) sind EINE Gruppe — ganz oder gar nicht;
  scheitert ein Eintrag, rollt der ganze Beleg samt Buchungen zurück. Das Ändern (Positionen/Zahlungen ersetzt) wird mit delete+insert
  in derselben Gruppe abgebildet.
- **Kein Doppel:** Einspielen ist reines Upsert der Zeile (keine Hausfolge, keine Buchung); doppelt eingespielt = unverändert.
- **R6D** gilt weiter (keine Anzeige/Logik auf PC2), erweitert nur um die Wiederherstellung aus dem Sync-Server.
- **Bestand / Historie:** vorhandene Zeilen werden einmal als Schnappschuss eingereiht (keine erfundene Historie, keine Änderung an
  Geschäftsdaten); künftige über die Trigger.

Nachweise: g3-contract-closeout 44/0 (P5 Schnappschuss aller 16 Tabellen; P7 Rollback Altgold, eine Gruppe, keine Bildspalte, Schlüssel,
Wiederaufbau nur aus dem Server-Log identisch, gelöschte Zeile bleibt weg, vorhandene Bildspalte bleibt, doppeltes Einspielen ohne
Doppel/Buchung, Bildspalte abgewiesen), r1 16/0, manifest-drift, sync-integrity-audit 28/0, cargo `sync::` 733/0,
E2E b2-group-sync Phase R7 (echter Server: 8 Zeilen unter eigenem Schlüssel genau einmal, keine Bilddaten, Neustart ohne Doppel).

Grenzen (offen, unverändert): Alt-Bildwerte in den Altgold-Spalten, die nicht in Medien umgezogen sind, stehen nur in der
vollständigen Sicherung; ein älterer Empfänger (PC2 0.8.101/0.8.133) kennt die 6 Tabellen nicht und stellt ihre Einträge in
Quarantäne (PC2 muss vor dem Wiedereinschalten auf diese Version); Neuaufbau nur über Cursor 0; die 8 bestätigten Altfehler.

## 16. v0.8.134 Release-Vorbereitung (12.12.2026, lokal, nicht gepusht/getaggt/veröffentlicht/installiert)

**Inhalt:** §14 Additional Costs & Item History (inkl. E1 eigene Reparaturen ab Stichtag als Aufwand), §15.1 F-132-1
Changelog-Fehlersicherheit, §15.2/§15.5 G1/G2 und Gruppenprüfsumme, §15.3/§15.7 Recovery (Vertrag 76 Tabellen, 16
Primary-only gespiegelt), §15.6, Performance C1–C3 (`docs/ai/performance-c1-c3.md`).

**Stand:** Branch `feature/item-costs` über origin/main 6366ddf3. Version-Commit d48b02c7, Release Notes
`RELEASE_NOTES_v0.8.134.md`. Die Vorgängerversion ist unverändert v0.8.133 (Production und Public Latest).

### 16.1 Migrationsprobe 0.8.133 → 0.8.134 (`test/e2e/release-0134-migration.e2e.mjs`, 17/0)

**Aufbau:**
- Kopie der Sicherung `2026-12-10_nach-v0.8.133` im isolierten E2E-Profil: lataif.db, Server-DB, media.
- Nicht kopiert: der Datenort-Zeiger und der KI-Schlüssel.
- Zwei Starts.

**Ergebnisse:**
- **Schema:** item_cost_entries, die Gruppen-Spalten, Staging und die Spiegel-Tabellen sind angelegt, Server-Migration 22 ist angewandt.
- **Recovery-Schnappschuss:**
  - einmal eingereiht: 16 Tabellen, 86 Zeilen;
  - jede Zeile steht genau einmal im Server-Log;
  - keine Bildspalten im Log;
  - der zweite Start reiht nichts erneut ein (+0).
- **Integrität:** beide Datenbanken ok, keine Fremdschlüssel-Verletzung.
- **Hauptbuch:** 1.812 Zeilen, Soll = Haben = 580.014,057, inhaltsgleich.
- **Geschäftstabellen:** alle 105 inhaltsgleich, bis auf unverändertes Startverhalten aus 0.8.133:
  - `products.days_in_stock` (Lagertage-Automatik);
  - eine Zeile `categories.updated_at`;
  - die Anmeldung der Probe.
- **Medien:** 2.054 Dateien byte-gleich, Medien-Tabellen inhaltsgleich.
- **C1:** 500 Aufträge je Start, nicht erledigte Aufträge unverändert.

### 16.2 Build (Staging `E:\software\lataif\release-staging\v0.8.134`)

| Artefakt | Wert |
|---|---|
| Setup | 18.114.061 B, SHA-256 0e500276… |
| .sig | 04f1257a… |
| latest.json (ohne BOM) | a0c97c8f… |
| lataif.exe | f401ee4e…, Version 0.8.134 |

- **Signatur:** gültig (6C3EE2144C0C6F91), die Gegenprobe mit einem veränderten Byte wird abgelehnt.
- **Frontend:** dist ist ein Neubau aus HEAD, alle 308/308 Dateien sind im Programm eingebettet.
- **Programm:** keine E2E-Werkzeuge enthalten.

### 16.3 Tests (wiederverwendet, nicht wiederholt)

E2E 12.12.:

| Harness | Ergebnis |
|---|---|
| ai-opt-ui | 84/0 |
| list-back-state | 30/0 |
| collections-model-gallery | 45/0 |
| item-costs | 14/0 |
| correct-vat | 15/0 |
| mobile-multi-image | 47/0 |
| mobile-item-edit | 78/0 |
| b2-group-sync | 25/0 |

Dazu kommen die Node- und Cargo-Gates aus §15.5–§15.7 und C1–C3.

### 16.4 Bekannte Altfehler und Einschränkungen (unverändert offen)

- **Altfehler:**
  - 4 vorbestehende Node-Testfehler (sql.js in applyEditBatch, `performance-c1-c3.md`);
  - aus §13.3: F-132-2 (Test-PC2-Speicherreste unter dem echten LOCALAPPDATA) und F-132-3 (`test/e2e/stock-lot-ui.e2e.mjs` veraltet seit 23.09./28.09.: 4 Prüfungen scheitern am nativen `window.confirm`, 55 grün).
- **Grenzen aus §15.7:**
  - Alt-Bildwerte im Altgold-Handel;
  - Neuaufbau nur über Cursor 0.
- **PC2:** muss vor dem Wiedereinschalten auf 0.8.134. Ältere PC2 stellen die neuen Tabellen in Quarantäne und kennen die neuen Fernbefehle nicht.
- **Befund:** Die Log-Kennungen des Servers springen bei Gruppen-Staging. Das sind Lücken in der Nummerierung, kein Doppel.

Nächster Schritt nur auf Owner-Ansage: main FF, Tag v0.8.134, Veröffentlichung, Installation (Sicherung vorher). → **erledigt, siehe §16.5.**

### 16.5 Veröffentlichung und Produktionsabschluss (12./13.12.2026) — KANONISCH ABGESCHLOSSEN

**Veröffentlichung (12.12.):**
- origin/main per Fast-forward 6366ddf3 → d01959f4.
- Annotierter Tag **v0.8.134 → d48b02c7** (Build-Quelle; danach nur Doku).
- GitHub-Release **v0.8.134 Latest** (nicht Entwurf, nicht Vorabversion) mit Setup, `.sig` und `latest.json`.
- Die öffentlichen Downloads sind byte-gleich mit dem Staging:
  - Setup 0e500276…;
  - .sig 04f1257a…;
  - latest.json a0c97c8f….
- Endpunkt `releases/latest/download/latest.json` antwortet 200, ohne BOM, Version 0.8.134, und verweist auf die v0.8.134-URL.
- Die Signatur des Downloads ist gültig (Schlüssel 6C3EE2144C0C6F91); die Gegenprobe mit einem veränderten Byte wird abgelehnt.

**Installation (12.12.):**
- Sicherung **2026-12-12_vor-v0.8.134** bei geschlossener App auf E: und F:. 2668 Dateien, geprüft 0 Abweichungen, Manifest E: = F:.
- Installiert wurde nur das öffentliche Setup (SHA geprüft) mit `/S /UPDATE`, ExitCode 0.
- Version 0.8.134 laut VersionInfo, Registrierung „LATAIF 0.8.134“.
- Die Daten nach der Installation sind byte-gleich mit der Sicherung (lataif.db 0e53972a…, Server 34a1ad04…).
- Die App hat Claude nie gestartet; den ersten Start hat der Owner am 13.12. gemacht.

**Prüfung nach dem ersten Start (13.12.): 28/0**, auf einer stabilen Kopie, nur lesend.
- **Datenbanken:** beide heil.
- **Schema:** genau die neuen Tabellen (`item_cost_entries`, `sync_mirror_baseline`, `sync_mirror_dirty`) und die Gruppen-Spalten in `sync_changelog`; nichts fehlt.
- **Geschäftsdaten:**
  - Hauptbuch-Salden unverändert und ausgeglichen;
  - Margin-Zeilen, final_issued_at (49/111), CON-6 und die 5 umgestellten Altartikel unverändert;
  - keine fachliche Zeile neu, weg oder geändert.
- **Erwartete Startänderungen:**
  - `days_in_stock` (426), `categories.updated_at` (1);
  - 1 Einstellung;
  - Lesemarke des Abgleichs.
- **Medien:** 2093 = Sicherung; Medien und Generationen unverändert.
- **Recovery-Schnappschuss:**
  - 16 Primary-only-Tabellen, **91 Zeilen je genau einmal** im Server-Log, Spiegel-Ausgang leer;
  - **91 vollständige Vorgangsgruppen**, 0 unvollständig, Staging leer.
- **Abgleich:**
  - Ausgangskorb leer, Lesemarke 8270 = Server-Ende 8270;
  - keine historische Bereinigung: Changelog, Audit und Server-Log mit 0 entfernten und 0 geänderten Zeilen.
- **C1:** genau **500** erledigte Foto-Aufträge älter als 30 Tage entfernt (Grenze je Start); 2 nicht erledigte unverändert. Weitere alte Aufträge folgen bei den nächsten Starts.
- **Additional Costs:** 0 Einträge; es wurden keine künstlichen Vorgänge angelegt.
- **Sperren und Wartung:** kein Wartungslauf, keine Wartungssperre; `LATAIF-AKTIV.lock` wurde von der laufenden App gehalten.

**Kurzprüfung durch den Owner (13.12.):** Costs & History, Artikelliste (Suche, Filter, Fotos, Zurück), Search by Photo und Mobile angesehen und in Ordnung. Die Artikelliste hat keine Sortierung zum Anklicken; es wurde keine Sortierung geprüft.

**Sicherung nach der Installation:** **2026-12-13_nach-v0.8.134** bei geschlossener App auf E: und F:. 2668 Dateien, geprüft 0 Abweichungen, Manifest E: = F:.

**Bleibt unverändert offen:**
- die Altfehler und Grenzen aus §16.4;
- **PC2 bleibt aus, bis er auf 0.8.134 aktualisiert ist** (vorher die Outbox prüfen).
- Tag und Latest bleiben auf v0.8.134 / d48b02c7. Dieser Doku-Commit liegt nur auf main.

