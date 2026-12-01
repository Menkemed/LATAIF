# Search by Photo — Architekturvorschlag (P4, 01.12.2026, nur Analyse)

Ziel: In Collections ein Kundenfoto hochladen und optisch ähnliche vorhandene Uhren oder Schmuckstücke finden. Implementierung und endgültige Architektur werden separat freigegeben.

## Ausgangslage im Code

- **Je Artikel:**
  - `products.image_description`: gpt-4o-mini-Beschreibung des Hauptfotos.
  - `products.image_embedding`: `text-embedding-3-small` der Beschreibung, 1.536 Dimensionen, Float16, 3 kB.
  - `products.image_hash`: Schlüssel, um ein schon beschriebenes Foto wiederzuverwenden.
  - Bestand: 498 von 499 Artikeln haben einen Vektor.
- **Es gibt keinen echten Bild-Vektor.** Das Embedding misst die sprachliche Nähe zweier Beschreibungen, nicht das Bild selbst. Das ist im Code dokumentiert (`ai-service.ts`, „Embedding-Falsch-Positiv-Problem“).
- **Gemessene Kosten** (`ai-usage.json`, Preise aus `ai-usage-view.ts`):

  | Vorgang | Token | Kosten |
  |---|---|---|
  | Fotobeschreibung | ≈ 22.000–26.000 Eingabe | ≈ 0,004 USD |
  | Embedding | ≈ 90 | ≈ 0,000002 USD |
  | Paarvergleich (2 Bilder) | – | ≈ 0,008 USD |

- **Ähnlichkeitssuche** (P2, `test/perf/scale-ai.mjs`): Top-10 über alle Vektoren dauert 1 ms (heute), 23 ms (10k) und 115 ms (50k), linear im Speicher.

## Optionen

| | A: Beschreibung + vorhandene Embeddings | B: lokale Bild-Embeddings (CLIP/SigLIP, ONNX) | C: Cloud-Bild-Embeddings (anderer Anbieter) | D: A oder B + KI-Nachprüfung der Top-Treffer |
|---|---|---|---|---|
| **Ablauf je Suche** | Kundenfoto → gpt-4o-mini-Beschreibung → `text-embedding-3-small` → Kosinus gegen den Bestand → Top-20 | Kundenfoto → lokales Modell → Kosinus gegen eigene Bild-Vektoren → Top-20 | Kundenfoto → Anbieter-API → Kosinus | Top-10 aus A/B, dann **ein** gpt-4o-mini-Aufruf mit Kundenfoto + Kandidaten-Miniaturen zum Ordnen |
| **Bestehende Embeddings** | **vollständig wiederverwendet**, keine Neuberechnung | bleiben unberührt; **neue** Bild-Vektoren für alle Fotos einmalig lokal (kostenlos, im Hintergrund) | neue Vektoren für alle Fotos (einmalig, kostenpflichtig) | wie A bzw. B |
| **Qualität Blickwinkel / Hintergrund / Licht** | mittel: Die Beschreibung ignoriert den Hintergrund weitgehend, verliert aber feine Merkmale; „schwarzes Zifferblatt, Stahl“ trifft viele | gut bei Licht und Winkel; Hintergrund und Handgelenk stören (Zuschneiden hilft); Lücke Studiofoto ↔ Handyfoto | ähnlich B, je nach Modell | **am besten**: Die Vision-KI sieht echte Merkmale (Referenz, Lünette, Zeiger) |
| **Speicher bei 50.000** | 0 zusätzlich (heute 150 MB Vektoren in `lataif.db`) | 512 Dim. Float16 = 1 kB → **≈ 51 MB** (Int8 ≈ 26 MB), getrennt von `lataif.db` ablegen; RAM ≈ 100 MB als Float32Array | ähnlich B | wie A/B |
| **Kosten je Suche** | ≈ 0,004 USD | 0 | Bruchteil eines Cents (anbieterabhängig) | + ≈ 0,005–0,01 USD |
| **Kosten je Artikel** | 0 (schon bezahlt; neue Artikel wie heute ≈ 0,004 USD) | 0 | einmalig, gering | wie A/B |
| **Geschwindigkeit** | 3–8 s (zwei Online-Aufrufe) + < 0,2 s Suche | ≈ 0,1–0,3 s Modell (CPU) + < 0,05 s Suche; Erstberechnung 50k ≈ 1–2 h im Hintergrund | 0,5–2 s | + 3–6 s |
| **PC2 / Handy** | über den Primary (wie `identify_remote`): PC2 schickt das Foto, der Primary rechnet; alter PC2 0.8.101 ohne Knopf | Modell nur am Primary (150–350 MB); PC2 über die Primary-Route | über den Primary (Schlüssel dort) | über den Primary |
| **Neue Abhängigkeiten** | keine | ONNX-Laufzeit + Modell im Installer oder als Download; Lizenz prüfen | neuer Anbieter, neuer Schlüssel, Fotos an Dritte | keine weiteren |
| **Risiko** | Falschtreffer bei generischen Beschreibungen | Installer-Größe, CPU auf schwachen Rechnern, Qualität bei Handyfotos ungeprüft | Datenschutz, Kosten, Anbieterbindung | Kosten je Suche |

## Empfehlung

1. **Stufe 1 jetzt: Option A**, optional mit D als Schalter „Mit KI nachprüfen“.
   - Sie nutzt den ganzen Bestand ohne Neuberechnung, braucht keine neue Abhängigkeit und kein Schema.
   - Kosten ≈ 0,004 USD je Suche, gezählt im vorhandenen Zählwerk.
   - Nur der Primary rechnet; PC2 und Handy gehen über eine Primary-Route.
   - Die Ergebnisliste zeigt den Score und das Hauptfoto. Treffer sind Vorschläge, nie automatische Zuordnungen.
2. **Vor einer Entscheidung für B: kleine Qualitätsprobe.**
   - Anfragen sind die vorhandenen Galeriefotos (zweites und drittes Foto eines Artikels, also ein anderer Blickwinkel), plus etwa 20 echte Kundenfotos bekannter Stücke.
   - Gemessen wird Top-1/Top-5 für A und B. B läuft lokal kostenlos; A kostet etwa 0,004 USD je Probefoto, das braucht eine Owner-Freigabe.
3. **Option B nur, wenn A in der Probe nicht reicht.**
   - Die Bild-Vektoren lägen in einer eigenen Datei oder Tabelle **außerhalb** des Gesamtexports. Sonst wächst jedes Speichern (P2: Engpass 3).
   - Sie werden im Hintergrund am Primary berechnet. Die vorhandenen Text-Embeddings bleiben für den Duplikat-Scan.
4. **Option C nicht empfohlen:** neuer Anbieter, Fotos an Dritte, kein Vorteil gegenüber B.

## Offene Entscheidungen

- Ist Option A als erste Stufe gewünscht, mit oder ohne KI-Nachprüfung (D)?
- Wird die bezahlte Qualitätsprobe freigegeben (≈ 0,1–0,5 USD)?
- Option B: Darf der Installer wachsen (Modell 150–350 MB), oder wird das Modell nachgeladen?
- Wo genau soll der Knopf in Collections sitzen? Und auch am Handy?
