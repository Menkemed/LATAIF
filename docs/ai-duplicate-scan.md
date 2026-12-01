# KI-Duplikat-Scan mit Paar-Cache (P3, 01.12.2026, lokal, nicht released)

Einstellungen → Duplicates. Kern: `src/core/ai/duplicate-scan.ts`; die Seite (`SettingsPage.tsx`, `DuplicatesTab`) ruft nur noch `stage1Candidates` und `runStage2` auf.

## Ablauf

1. **Stufe 1, lokal, unverändert:**
   - Kosinus ≥ 0,75, nur gleiche Kategorie.
   - Keine Stücke derselben Modellgruppe, keine Stücke mit verschiedenen Seriennummern.
   - Absteigend sortiert.
   - Gegenprobe gegen die alte Schleife: synthetisch und auf einer Kopie der Produktions-DB identisch.
2. **Stufe 2, KI-Fotovergleich** (`pairwiseVisualMatch`, gpt-4o-mini), höchstens ein Aufruf je Fotopaar:
   - **Paar-Cache:**
     - Schlüssel = SHA-256 aus `dp1|Modell|PAIRWISE_PROMPT_VERSION` und den SHA-256 beider Fotos (Reihenfolge egal), gekürzt auf 96 Bit.
     - Gespeichert im lokalen WebView-Speicher (`lataif.duplicatePairCache`), je Rechner.
   - **Invalidierung:**
     - Ein neues Hauptfoto ergibt einen neuen Schlüssel.
     - Ändert sich das Modell oder der Auftrag (`PAIRWISE_SYSTEM_PROMPT`, `PAIRWISE_USER_PROMPT`, `PAIRWISE_PARAMS` → Fingerabdruck `PAIRWISE_PROMPT_VERSION`), wird der ganze Cache verworfen.
     - Kategorie, Modellgruppe und Seriennummer prüft Stufe 1 bei jedem Scan neu.
   - **Nur gültige Urteile werden gespeichert:** `valid` = Antwort mit auswertbarem `isMatch`. HTTP-Fehler, nicht auswertbare Antworten und fehlende Fotos nie; sie werden beim nächsten Scan erneut versucht.
   - **Im selben Scan:** Paare mit denselben zwei Fotos teilen einen Aufruf. Byte-gleiche Fotos gelten ohne Aufruf als „gleich“, weil die KI zweimal dasselbe Bild sähe.
   - **Begrenzt:**
     - höchstens 12.000 Urteile (≈ 1–2 MB); darüber fallen die am längsten ungenutzten weg;
     - Begründung nur bei „gleich“;
     - ein voller Speicher lässt den Scan ohne Cache laufen.
   - **Meldung nach dem Scan:** „AI checks: N new, M reused[, F failed]“.

## Messung (ohne kostenpflichtige Aufrufe, Attrappe)

- **Wiederholter Scan, unverändert:** 0 Aufrufe statt aller Kandidaten. 45/45 Paare kommen aus dem Cache.
- **Drei Fotos geändert, 1.770 Kandidaten:** 174 Aufrufe statt 1.770 (−90 %).
- **Verwaltungsaufwand:** 70–180 ms je Scan für 1.770 Paare (Hashing und Speicher), ohne KI-Wartezeit.
- **Produktionskopie (498 Artikel mit Vektor):**
  - Stufe 1 liefert 1.413 Kandidaten in ≈ 40 ms.
  - Der erste Scan kostet weiterhin 1.413 Aufrufe; jeder weitere nur noch die Paare mit neuen Fotos.

## Untersucht, nicht geändert (Owner-Entscheidung)

- **Schwelle der Vorfilterung** (Prod-Kopie, 1.413 Kandidaten bei ≥ 0,75):
  - ≥ 0,80 → 551 (−61 %), ≥ 0,85 → 184 (−87 %), ≥ 0,88 → 89 (−94 %).
  - Spart Aufrufe, kann aber echte Duplikate mit anderem Blickwinkel verlieren.
  - Ohne bewertete Stichprobe nicht verantwortbar. Bleibt 0,75.
- **Prompt-Reihenfolge:**
  - Der feste Teil (System + Text) ist ≈ 150 Token, unter der Schwelle für automatisches Prompt-Caching beim Anbieter (1.024 Token).
  - Eine andere Reihenfolge spart nichts. Die Kosten liegen in den zwei Bildern.
  - `detail: "low"` würde Bild-Token stark senken, aber feine Merkmale (Referenz, Zifferblatt-Text) verschlechtern. Nur mit Qualitätsprobe.
- **SyncDuplicateGuard** (LAN-Peer-Pull, heute nicht erreichbar) nutzt `pairwiseVisualMatch` unverändert, ohne Cache.

## Tests

- `test/ai-opt/duplicate-scan.test.ts` 23/0;
- `test/ai-opt/photo-ai.test.ts` 25/0 (Quelltext-Pin auf das neue Modul umgestellt);
- tsc (`tsconfig.app.json`) 0.
- Nicht in der echten App/E2E geprüft.

## Nachtrag P3-Abschluss (01.12.2026)

- **Artikelregeln vor jedem Bildurteil** (`pairAllowed`): verschiedene Artikel, gleiche Kategorie, nicht dieselbe Modellgruppe, nicht zwei verschiedene Seriennummern.
  - Gilt in Stufe 1 und **erneut in Stufe 2**: vor dem Gleiches-Foto-Urteil und vor jedem Cache-Treffer.
  - Ein Paar, dessen Artikel nicht im Scan stehen, wird nie geprüft (fail-closed).
  - Zähler `refusedByRules`.
- **Der Cache speichert nur Bildurteile** über Fotopaare (Schlüssel aus Foto-Hashes, ohne Artikel-ID, ohne Seriennummer).
  - Ein gespeichertes „gleich“ für zwei Fotos gilt nie für zwei Varianten einer Modellgruppe mit denselben Fotos.
  - Das Gleiches-Foto-Urteil wird nie gespeichert.
- **Unverändert:** Schwelle 0,75, Bildqualität (keine `detail`-Änderung).
- **Tests** `duplicate-scan` 31/0. Neu ist Fall 12: Varianten mit gemeinsamem Foto, verschiedene Seriennummern, andere Kategorie, umgangene Stufe 1, Cache-Inhalt.

## E2E-Nachweis Paar-Cache (v0.8.119)

`ai-opt-ui`, Fälle P3-E1 bis P3-E5, mit simulierter KI:
- zwei Artikel mit **verschiedenen** Fotos und ähnlichen Vektoren;
- erster Scan: genau 1 Fotovergleich;
- Cache: 1 Bildurteil, ohne Artikel-ID oder Namen;
- erneuter Scan: 0 Aufrufe („0 new, 2 reused“);
- **nach App-Neustart:** 0 Aufrufe, das Urteil kommt aus dem gespeicherten Cache.
