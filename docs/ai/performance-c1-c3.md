# PERFORMANCE C1–C3 (12.12.2026, feature/item-costs, lokal, nicht released)

Grundlage: Größen-/Tempo-Analyse 10./11.12. (Punkte 2–4) und `test/perf/README.md` (P2-Skalierung).
Messbasis: Kopie von `E:\LATAIF\Manual-Backups\2026-12-10_nach-v0.8.133\Data\lataif.db` (546 Artikel, 811 Foto-Aufträge).
Nur die Kopie wurde verändert; die Produktionsdatenbank wurde nicht angefasst.

## C1 — Erledigte Foto-Aufträge bereinigen (Commit e657f36a)

**Vertrag** (`src/core/media/ingest-job-retention.ts`):

- **Gelöscht wird nur** ein Auftrag mit allen drei Merkmalen:
  - Zustand `ready`;
  - `completed_at` älter als 30 Tage;
  - kein offener Auftrag (accepted … cleanup_pending) zum selben Ziel (Mandant, Filiale, Art, Datensatz, Rolle).
- **Nie gelöscht werden:**
  - `failed`, `quarantined` und `expired` (Fehlersuche);
  - offene Aufträge;
  - die Belegaufträge der Wartung „ersetzte Bearbeitungspläne“ (`SUPERSEDED_EDIT_PLAN_CASES`).
- **Fotos und Bilddateien** fasst C1 nicht an. Kein Medium hängt an einem `ready`-Auftrag:
  - Sicherung, Freigabe, Recovery, Vektor-Abgleich und Resolver lesen nur nicht-abgeschlossene Aufträge;
  - Wiederholung und Idempotenz (Handy-Retry, Fortsetzen nach Neustart) brauchen nur Aufträge, die jünger als 30 Tage sind.
- **Ablauf:**
  - Start am Primary: ein Stapel von höchstens 500 Aufträgen, im Hintergrund über `runOnPrimary`;
  - PC2 überspringt die Bereinigung (die Tabelle ist lokal und wird nicht abgeglichen);
  - ein Fehler wird nur gemeldet, der Start läuft weiter.

**Messung:**

| Kennzahl | vorher | nachher |
|---|---|---|
| Foto-Aufträge | 811 | 202 |
| Auftragsdaten | 1,20 MB | 0,31 MB |
| Datenbankdatei | 26,36 MB | 24,80 MB (erst nach „Verdichten“) |

- Es wurden 609 Aufträge in rund 0,44 s gelöscht.
- 2 alte Belegaufträge bleiben bewusst stehen.
- Test: `test/perf/c1-ingest-job-retention.test.ts`, 14/0.

## C2 — Duplikat-Scan inkrementell (Commit dcb39505)

**Vertrag** (`stage1CandidatesIncremental` in `src/core/ai/duplicate-scan.ts`):

- **Fingerabdruck je Artikel:** Kategorie, Modellgruppe, normierte Seriennummer und der Vektor (bitgenau, 2×32-Bit-Hash).
- **Inkrementeller Lauf:**
  - Paare zweier unveränderter Artikel werden aus dem letzten Lauf übernommen;
  - nur neue oder geänderte Artikel werden gegen alle verglichen;
  - gelöschte Artikel fallen mit ihren Paaren weg.
- **Ergebnis identisch zum vollen Scan:** gleiche Paare, gleiche Kosinuswerte, gleiche Reihenfolge. Die Reihenfolge ist bei gleichem Kosinus über den Listenindex festgelegt.
- **Voller Scan als Rückfall**, wenn einer dieser Fälle eintritt:
  - kein Stand, beschädigter Stand oder ungültige Indizes;
  - andere Version oder Schwelle;
  - mehr als 50 % der Artikel geändert;
  - doppelte Kennung;
  - Speicherfehler;
  - kein IndexedDB vorhanden;
  - `full: true`.
- **Stand:** in IndexedDB `lataif-duplicate-scan`, nur auf diesem Rechner. Er übersteht Neustarts. Gespeichert wird höchstens die Paar-Obergrenze von 5 Mio.
- **Stufe 2** (KI-Bestätigung, Paar-Cache P3) bleibt unverändert.

**Messung** (Prod-Vektoren 1536-dimensional; ab 2.000 Artikeln aus diesen skaliert; ein neuer Artikel):

| Artikel | voller Scan | inkrementell | unverändert |
|---|---|---|---|
| 543 | 41 ms | 8 ms | 9 ms |
| 2.000 | 592 ms | 47 ms | 39 ms |
| 5.000 | 3.776 ms | 108 ms | 126 ms |

Test: `test/perf/c2-incremental-dup-scan.test.ts`, 24/0. Er prüft Gleichheit bei: neu, mehrere neu, Vektor, Kategorie, Modell, Seriennummer, gelöscht, umsortiert, Neustart, beschädigt, Version, Schwelle und mehr als die Hälfte geändert.

## C3 — Schlanke Artikelliste (Commit 60018c9a)

**Vertrag:**

- `loadProductsFor` liest alle Spalten außer `image_embedding` und `image_description`. Die Spaltenliste kommt per `PRAGMA table_info`.
  - Die Liste hat beide nie gelesen.
  - Alle übrigen Felder bleiben Feld für Feld gleich (Test gegen Stand dcb39505).
- `loadProductEmbeddings(branchId?, ids?)` in `src/core/ai/product-embeddings.ts` holt die Vektoren frisch, wenn sie gebraucht werden.
  - Dieselbe Regel wie früher in der Liste: Filiale, ohne `bulk-%`, `decodeEmbedding` für Float16 und Alt-JSON.
  - Fehlend, leer oder unlesbar heißt: kein Vektor.
- **Verbraucher**, die jetzt nachladen:
  - Fotosuche am Primary;
  - Duplikat-Scan, Vektor-Zählung und Nachberechnen in den Einstellungen;
  - Duplikat-Schutz beim Handy-Import (`SyncDuplicateGuard`);
  - Duplikatprüfung `findDuplicates` (nur wenn der Kandidat einen Vektor hat);
  - `backfillEmbeddings`.
- **PC2:** Die Liste kam schon seit v0.8.116 ohne Vektoren. Die Fotosuche läuft dort weiter über den Primary (`photo-search-command`, liest selbst aus der Datenbank). `loadProductEmbeddings` liefert am Client leer, wie bisher.
- **Einzelansichten** lesen weiterhin die ganze Zeile.

**Messung:**

| Lauf | Artikelliste laden | Liste im Speicher (JSON) | Vektoren bei Bedarf |
|---|---|---|---|
| Prod-Kopie | 23,0 → 11,0 ms | 16,74 → 0,47 MB | 6,4 ms |
| synthetisch (300) | 12,3 → 5,4 ms | 6,07 → 0,19 MB | – |

Test: `test/perf/c3-product-list-lean.test.ts`, 21/0.

## Neue Befunde

- Die C1-Bereinigung verkleinert die Datei erst nach „Verdichten“ (VACUUM). Ohne Verdichten werden nur Seiten frei.
- Der Duplikat-Scan scheiterte bisher nicht an Stufe 1, sondern skalierte quadratisch (5.000 Artikel: 3,8 s). Inkrementell bleibt er linear je neuem Artikel.
- `image_description` (0,28 MB) wurde von keiner Oberfläche gelesen, lag aber mit in der Liste.

## Abschlussprüfung (12.12.2026, isolierte E2E-Builds Primary + PC2)

| Harness | Ergebnis | prüft |
|---|---|---|
| ai-opt-ui (erweitert um C1-E1..E4, C2-E1..E6) | 84/0 | C1 am Start, C2 bei Neuanlage, Bearbeitung und Neustart, Fotosuche Primary und PC2, Artikeldetails, Textsuche |
| list-back-state | 30/0 | Liste: Suche, Filter, Sortierung, Zurück (Primary und PC2) |
| collections-model-gallery | 45/0 | Galerie, Mini-Bilder, Vorschaubilder (Primary und PC2) |
| item-costs | 14/0 | Additional Costs und Item History (Primary und PC2) |
| correct-vat | 15/0 | Correct VAT (Primary und PC2) |
| mobile-multi-image | 47/0 | Mobile-Fotoupload |
| mobile-item-edit | 78/0 | Mobile-Artikelbearbeitung |
| b2-group-sync | 25/0 | Sync- und Recovery-Smoke (echter Primary ↔ Server) |

**Neuer Befund, behoben:**
- Die Start-Wartung läuft je Programmstart zweimal: beim Öffnen der Datenbank und nochmals bei der Anmeldung.
- Dadurch bereinigte C1 beim ersten Start 2×500 statt höchstens 500 Aufträge. Das zeigte die E2E-Prüfung mit 620 Aufträgen.
- Seit der Korrektur läuft die Bereinigung nur beim ersten Aufruf je Programmstart. E2E: 500 beim ersten Start, der Rest beim nächsten.

**Vorbestehende Fehler (präzisiert):**
- Genau **4** Tests scheitern, und zwar identisch auch ohne C3: superseded-edit-plans, text-only-edit, edit-activation, frozen-retry. Ursache ist ein sql.js-Fehler in applyEditBatch.
- Der früher als fünfter genannte Test datenordner-sperre ist grün (55/0). Der Filter hatte nur seine deutsche Ergebniszeile nicht erkannt.
