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

### F-B2-3: Ein veralteter fremder Vollschnappschuss überschreibt alle neueren Felder (hoch, heute nur mit Alt-Rechnern)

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
| Wie werden eigene, enthaltene Änderungen erkannt? | Nur über Inhaltsgleichheit mit dem eigenen Ausgangskorb (`ownKey`). Der Log trägt keine Herkunft und keine Kennung (RV4). Gesendete Zeilen löscht die Aufräumung nach 7 Tagen; danach fehlt der Beleg (RV3). |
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
- Grenze: Nach 7 Tagen ist der Beleg weg, dann gilt das heutige Verhalten. Das betrifft nur Neuaufbau und Wiederholung nach langer Zeit.

**Optionen für fremde Einträge:**

1. **(empfohlen)** Für fremde Einträge bleibt das heutige Verhalten, bis Schritt 2 jedem Eintrag eine Vorgangskennung und eine Basisfassung gibt. Die Server-Spalten `operation_id` und `record_revision` gibt es schon. Danach werden ein Vorgang ganz angewendet oder ganz in die Quarantäne gelegt und echte Konflikte erkannt. Heute schreiben keine fremden Rechner (PC2 bleibt bis zum Update aus); das Restrisiko steht in der Release-Notiz.
2. Quarantäne je Push-Stapel (gleiches `created_at`). Unvollständig, weil eine Handlung über die 100er-Grenze verteilt sein kann.
3. Nach dem ersten fremden Konflikt alle weiteren fremden Einträge anhalten. Das ist konsistent, aber blockierend: ein Head-of-line-Stall, den die Quarantäne gerade abgeschafft hat.

Entscheidung nötig: B2.1a umsetzen (ohne den Fremd-Teil von Punkt 3) und Option 1 für fremde Einträge?
