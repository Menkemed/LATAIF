# Runbook: Altfoto-Umstellung (5 Altartikel) + Changelog-Verschlankung

Stand: 09.12.2026. Fix `4d691864` (Basis v0.8.129 `5d05ee0b`), released als **v0.8.130** (`818114da`, Release Notes `RELEASE_NOTES_v0.8.130.md`). **Produktiv abgeschlossen am 09.12.2026** (siehe „Produktionsabschluss“).

Jeder dieser Schritte braucht eine eigene Owner-Freigabe:
- Release
- Installation
- Umstellung
- Verschlankung

## Betroffen

CAR-BGJ-024, CAR-BGJ-025, CAR-BGJ-026, VAN-BGJ-034 und VAN-BGJ-035. Alle haben:
- ein eingebettetes Foto in `products.images`,
- genau einen Galerie-Link,
- einen fertigen Ingest-Job vom 03.11.

Dazu kommen 68 historische Changelog-Zeilen mit eingebetteten Fotos (Primary 68, Server 68, aus 21 Artikeln).

## Ursachen

**A — Konflikt durch Größenklasse (nachgewiesen am Code):**
- 617a6107 (v0.8.111) übergibt dem Cutover die Größenklasse der Kategorie, hier `main30`.
- Die Jobs vom 03.11. liefen mit `standard`.
- Dieselbe deterministische Request-ID bekommt dadurch einen anderen `requestHash` → `MEDIA_INGEST_REQUEST_CONFLICT` → die Umstellung wird BLOCKED.

**B — Fotos kommen per Echo zurück (nachgewiesen aus den Changelog-Daten):**
- Das Leeren der Altspalte am 03.11. wurde nicht per `trackUpdate` abgeglichen.
- Der Primary zog danach seine eigenen älteren Vollzeilen-Snapshots vom Server zurück. Alle diese Zeilen stammen von `self-desktop`, keine von PC2.
- `prepareRecordImages` hielt das eingebettete Foto für ein neues Foto und schrieb es zurück.
- Spätere `image_description`-Schreibvorgänge machten den Zustand dauerhaft.

**C — neu komprimierte Bilder:**
- Zwei der Bilder (CAR-BGJ-026, VAN-BGJ-035) hat die Bildmigration vom 17.11. neu komprimiert: Generation 2 desselben Blobs; die Datei von Generation 1 ist gelöscht.
- Das gespeicherte Job-Ergebnis zeigt noch auf Generation 1.

## Fix (Commit `4d691864`)

- **`product-media-cutover.ts` + `coordinator.ts` (`readyJobResult`):** Ein früherer, fertiger Job wird nur übernommen, wenn alle diese Bedingungen gelten:
  - dieselben Bytes ergeben unter einer der Größenklassen `standard`, `main60` oder `main30` den gespeicherten Hash;
  - Artikel, Rolle, Slot (`sortOrder`/`isPrimary`) und `media_objects.master_blob_id` stimmen;
  - die **aktuelle** Generation von Haupt- und Vorschaubild ist per `readVerifiedMedia` lesbar.

  Sonst bleibt der Konflikt bestehen. Danach prüft wie bisher `assertExactManifest`.
- **`legacy-media-wiring.ts` + `productStore.cutoverLegacyGallery`:** Das Leeren schreibt `trackUpdate('products', id, { images: [] })`, wie `new-item-media.ts` es schon tut.
- **`pulled-record-images.ts`:** Bei einer gepullten `products`-Zeile wird nur `images` ignoriert, und nur wenn alle diese Bedingungen gelten:
  - der Artikel existiert lokal;
  - lokal ist `images` leer (`[]`);
  - die eingehende Liste ist nicht leer;
  - der Artikel hatte jemals einen `media_links`-Eintrag.

  Alle anderen Felder der Zeile werden übernommen.

**Warum keine legitime Bildänderung verloren geht:**
- Neue Fotos schreibt die aktuelle App nur über den Medienweg (`editProductWithMedia`, `createProductWithMedia`, `new-item-photos`, Mobile prepared mode).
- `images` ist in den Client-Befehlen von `product-commands.ts` verboten (FORBIDDEN).
- Artikel ohne Galerie und Artikel, die noch eingebettete Fotos tragen, behalten den bisherigen Vertrag.
- Eingebettete Fotoänderungen eines alten 0.8.101-Clients an Galerie-Artikeln werden bewusst ignoriert. PC2 bleibt bis zum Update außer Betrieb.

## Nachweise

**Tests:**
- `test/media04a3b2a/cutover-historic-profile.test.ts`: 46/0.
- `test/media-business/legacy-photo-echo.test.ts`: 25/0 (seit 09.12. mit §E6 Duplikat-Zusammenführen inkl. Gegenprobe).
- Mit dem Code vor dem Fix schlagen beide fehl.
- 198 betroffene Testdateien bestehen; TS-Gate (`tsconfig.app.json`) ohne Fehler. Am 09.12. wiederholt in einem frischen Checkout des Commits.

**Generalprobe 08.12. auf frischen Kopien von `2026-12-08_nach-v0.8.129`: 134/0.**

| Phase | Ergebnis |
|---|---|
| Vorbereitung | 21 |
| App, PC2 (neuer Client), Neustart | 42 |
| Werkzeug Stufe 3 + Verdichten + Idempotenz | 23 |
| nach Wartung | 17 |
| Offline-Replay inkl. Gegenprobe ohne Fix | 8 |
| Vergleich, Sicherung und Wiederherstellung | 23 |

- 5 Artikel umgestellt, 163,1 KB entfernt.
- Je Seite 68 Zeilen verschlankt: nur der Schlüssel `images` entfernt; IDs, Reihenfolge, Metadaten und alle anderen Zeilen byte-gleich.
- Die 16 Zeilen aus der Probe tragen 0 eingebettete Fotos.
- Größen: Primary 29,59 → 23,87 MB, Server 15,84 → 10,61 MB.
- Unverändert: Nummern, Gold-Nachweise und Buchhaltung.

**Ablage der Nachweise** (Skripte, Protokolle, `nachweise-final-review.txt`, mit SHA256SUMS, ohne Zugangsdaten):
- `E:\LATAIF\Manual-Backups\2026-12-08_altfoto-generalprobe`
- `F:\LATAIF-Backups\2026-12-08_altfoto-generalprobe`

Die Originalfotos liegen in `…\2026-12-08_altfotos-export` (22 jpg + `zuordnung.json`).

## Ausnahme `--erlaube-nur-primary 1350,1352` (einzige)

Die Primary-Zeilen #1350 (insert, POSTED) und #1352 (update, CANCELLED) gehören zu `stock_adjustments` ADJ-2026-000002 vom 20.10.:
- `synced=1`, auf dem Server keine Zeile zu diesem Datensatz;
- auf dem Server fehlen genau die IDs 1407/1409;
- den Datensatz gibt es nicht mehr.

Das ist der Rest des manuellen Eingriffs vom 20.10. (ITM-GLD-122 gelöscht, die Server-Zeilen bewusst entfernt) und kein Sync-Fehler. Am 09.12. erneut belegt in der Sicherung `2026-12-08_nach-v0.8.129`. Weitere Ausnahmen nur mit eigenem Nachweis.

## Produktiver Ablauf (nur auf Owner-Freigabe)

1. Release mit dem Fix bauen und auf dem Primary installieren. PC2 bleibt aus. Vor dem PC2-Update erst dessen Ausgangskorb prüfen.
2. Sicherung auf E: und F: (`manuelle-sicherung.mjs sichern`).
3. In der App: Settings → Storage maintenance → Dry run. Erwartet sind „To migrate 5“. Dann Apply. Erwartete Meldung: „5 product(s) migrated“.
4. App laufen lassen, bis der Ausgangskorb leer ist (Cursor = Server-Ende). Danach die App schließen.
5. Ausführen: `changelog-schlankung.mjs pruefen --stufe 3 --erlaube-nur-primary 1350,1352`.
6. Wieder zwei Sicherungen auf E: und F:. Dann `ausfuehren --stufe 3 … --bestaetigen <Name> --erlaube-nur-primary 1350,1352`.
7. Anschließend `ausfuehren --stufe verdichten …`.
8. App starten und prüfen:
   - die 5 Artikel zeigen das Galerie-Foto;
   - 0 eingebettete Fotos im Changelog;
   - Dry run zeigt 0 umzustellen.

## Offene Befunde (nicht Teil dieses Fixes, nicht behoben)

1. **Bearbeitungsformular:** Der Artikel-Bearbeitungsdialog initialisiert sich kurz nach dem Öffnen neu und verwirft sehr frühe Eingaben. In der Probe reproduziert (Notiz leer). Nicht bildbezogen. **B1 (Release B):** Ursache und Fix auf `fix/product-edit-input-loss`, siehe `b1-artikelmaske-eingabeverlust.md`; nicht released.
2. **Eigene Änderungen beim Abgleich:** Der Primary empfängt eigene ältere Changelog-Zeilen ohne allgemeinen Herkunftsfilter. Für `products.images` ist das abgefangen, allgemein bleibt es bestehen. **Auditiert in B2** (`b2-sync-integritaet-audit.md`, F-B2-1 bis F-B2-5): Die Ursache ist kein fehlender Herkunftsfilter, sondern das Anwenden ohne Fassungsvergleich. Vorschlag: Fassungsregel plus Laufnummer statt Filter.
3. ~~**Produktion:** Die Umstellung der 5 Altartikel steht dort aus.~~ Erledigt am 09.12.2026.
4. **Medien ohne Datei (unverändert, schon vor der Umstellung):** 57 Medienobjekte (57 Master- und 57 Varianten-Generationen) haben keine Datei unter `media/`. Keines ist aktiv verlinkt. Der Stand ist identisch zur Sicherung `2026-12-09_vor-altfoto-umstellung`. Nicht angefasst.
5. **PC2** steht auf 0.8.101 und bleibt bis zum Update aus. Vor dem Update zuerst dessen Ausgangskorb prüfen.

Befunde 1, 2, 4 und 5 bleiben für die folgenden Releases (B, C) offen.

## Produktionsabschluss (09.12.2026, Primary)

| Schritt | Zeit (UTC) | Nachweis |
|---|---|---|
| Installation v0.8.130 (Setup `4310d65b…`) | vor 14:28 | Daten = Sicherung, nach Erststart 22/0 |
| Umstellung (Settings → Storage, Owner) | 14:36:40 | 5 umgestellt / 0 Fehler, 19/0, nach Neustart 19/0, Dry run 0 |
| Changelog-Verschlankung Stufe 3 | 14:43:16 | 68/68 je Seite, 11/0, Dry run danach 0 |
| Verdichten | 14:49:22 | 12/0, alle Tabellen inkl. rowid byte-gleich |
| Abschlussprüfung im Betrieb | nach Start 17:50 Ortszeit | 8/0 + Medien + Pfade, siehe unten; Owner-Sichtprüfung der 5 Altartikel bestanden — **LEGACY_PHOTO_MIGRATION_PRODUCTION_COMPLETE** |

Abschlussprüfung im Betrieb:
- exe und Registry zeigen 0.8.130.
- Locator `E:\LATAIF\Data` unverändert seit 20.08.; `LATAIF-AKTIV.lock` wird gehalten.
- `integrity_check` ok auf beiden Datenbanken, Schema unverändert.
- Gegenüber `vor-verdichten` hat der Start nur `categories.updated_at` (1 Zeile) geändert.
- 0 eingebettete Fotos in Artikeln und im Changelog.
- Die 5 Altartikel haben je 1 Galerie-Link mit 2/2 Dateien vorhanden.
- Abgleich: Ausgangskorb 0, Cursor 7606 = Server-Ende.
- 2045 Mediendateien unverändert; 1476 aktive Generationen hash- und größengleich, 114 ohne Datei (Befund 4).

Größen in Bytes:

| | vorher | nachher | Ersparnis |
|---|---|---|---|
| Primary | 31.326.208 | 25.243.648 | 6.082.560 (19,4 %) |
| Server | 16.769.024 | 11.235.328 | 5.533.696 (33,0 %) |
| Gesamt | 48.095.232 | 36.478.976 | 11.616.256 (24,2 %) |

Der Primary ist nach dem Start um 1 Seite gewachsen.

Sicherungen, jeweils auf E: (`E:\LATAIF\Manual-Backups`) und F: (`F:\LATAIF-Backups`), dauerhaft:

| Sicherung | Manifest |
|---|---|
| `2026-12-09_vor-altfoto-umstellung` | `847b8c83…` |
| `2026-12-09_nach-altfoto-umstellung` | `a44c51e0…` |
| `2026-12-09_vor-verdichten` | `08203fca…` |

Die Fotos-Exporte liegen in `2026-12-08_altfotos-export` und `E:\LATAIF\Data\maintenance-logs\a2-stufe3-fotos-2026-12-09T14-43-16-119Z`.

## Geprüft und ungefährlich: Duplikat-Zusammenführen (Release-Gate 09.12.)

`mergeIntoExisting` ist im Betrieb erreichbar: Settings → Duplicates („merge all into master“) und der Sync-Duplikat-Dialog, beide über `mergeIntoExistingOnPrimary`. Es überträgt nur das, was in der Altspalte der **Quelle** steht, und nur, wenn das Ziel keins hat.
- Eine umgestellte Quelle hat `images = []`; ihre Galerie wandert über `mergeProductGallery`.
- Ein schon umgestelltes Foto kann auf diesem Weg also weder in die DB noch in den Changelog zurück.
- Belegt durch §E6a/b. Die Gegenprobe §E6c (nie umgestellte Quelle) zeigt, dass die Prüfung anschlägt.

Der Pull-Schutz greift hier nicht (lokaler Schreibweg) und wird auch nicht gebraucht. Kein Code geändert.

**Hinweis für den Ablauf:** Vor der produktiven Umstellung die 5 Altartikel nicht zusammenführen. Nach der Umstellung trägt kein Artikel mehr ein eingebettetes Foto (Generalprobe: 0). Neue Altbilder könnte nur ein alter 0.8.101-Client anlegen; PC2 bleibt bis zum Update aus.

## Git-Stand (09.12.)

- `fix/legacy-photo-cutover` = `origin/main` (`5d05ee0b`, v0.8.129) + 3 Commits (Fix, Runbook, Test/Doku Release-Gate). Fast-forward, `merge-tree` ohne Konflikt.
- Die lokale `main` (`bfcf3e38`) ist 263 Commits hinter `origin/main` und hat keine eigenen Commits; sie ist nicht die Integrationsbasis.
- Alle Dateien im Index LF wie im Repo. Die uncommitteten `src-tauri/gen/schemas/*.json` unterscheiden sich nur in den Zeilenenden (Build-Erzeugnis) und gehören nicht zum Fix.
