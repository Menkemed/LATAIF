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

## Qualitätsprobe Option A (01.12.2026, Owner-Freigabe ≤ 0,50 USD)

- **Ablauf:** wie in der App. gpt-4o-mini beschreibt das Foto (gleicher Auftrag, `PHOTO_DESCRIBE_*`), dann `text-embedding-3-small`, dann Kosinus gegen die **vorhandenen** 498 Embeddings einer **Kopie** der Produktions-DB.
  - Es wurde nichts neu berechnet, nichts in LATAIF geschrieben und kein Zählwerk berührt.
  - Keine automatische KI-Nachprüfung.
- **Kosten:** 63 Suchen, 126 Aufrufe, 1,43 Mio. Eingabe-Token, **0,218 USD gesamt = 0,0035 USD je Suche**.
- **Abfragen:**
  - Blickwinkel: das 2. Galeriefoto des Stücks, also ein echtes anderes Foto (31: 13 Uhren, 18 Schmuck).
  - Licht: das Hauptfoto dunkel und warm (16).
  - Hintergrund: das Hauptfoto 14° gedreht, kleiner, auf unruhigem Holz-Hintergrund (16).
- **Treffer:** Ein Treffer ist das Stück selbst oder ein Stück derselben Modellgruppe. Rang unter 498.

| Bedingung | n | Top-1 | Top-5 | Top-10 | Top-20 |
|---|--:|--:|--:|--:|--:|
| Licht (dunkel/warm) | 16 | 14 | 16 | 16 | 16 |
| Hintergrund + Drehung | 16 | 10 | 16 | 16 | 16 |
| anderer Blickwinkel (echtes 2. Foto) | 31 | 12 | 19 | 23 | 27 |
| … davon Uhren | 13 | 4 | 6 | 10 | – |
| … davon Schmuck | 18 | 8 | 13 | 13 | – |
| **gesamt** | 63 | 36 (57 %) | 51 (81 %) | 55 (87 %) | 59 (94 %) |

**Bewertung:**
- Licht und Hintergrund sind robust: immer in den Top-5, meist Platz 1.
- Ein **anderer Blickwinkel** ist die Schwäche.
  - Eine Uhr von der Seite oder von hinten wird anders beschrieben (Gehäuse, Boden statt Zifferblatt). Nur 6 von 13 Uhren landen in den Top-5.
  - Bei Schmuck sind es 13 von 18 in den Top-5.
- Die Probe ist klein (63 Suchen); die Zahlen sind eine Größenordnung, keine Statistik.

**Empfehlung:**
- Option A ist für eine Vorschlagsliste ausreichend: **Top-20 anzeigen**, Treffer in 94 % der Fälle.
- Umsetzen als Knopf **„Search by Photo“ neben der Collections-Suchleiste**, ohne automatische KI-Nachprüfung.
- Hinweis an der Oberfläche: „Foto möglichst von vorne (Zifferblatt / Schauseite)“.
- Option B (lokale Bild-Vektoren) nur, wenn der Blickwinkel-Fall im Alltag stört.

## Umsetzung v0.8.119 (Option A, Owner-Freigabe 01.12.2026, lokal, nicht released)

- **Bedienung:**
  - Knopf **„Search by Photo“** neben der Collections-Suchleiste (`PageLayout.searchAddon`).
  - Dialog `PhotoSearchModal`: Foto wählen (JPEG/PNG/WebP, ≤ 25 MB, im Browser auf ≤ 1.600 px verkleinert) mit Vorschau.
  - Hinweis „For best results, use a front-facing photo.“
  - Fortschritt in drei Stufen, **Cancel** jederzeit. Höchstens eine Suche gleichzeitig: Während einer Suche gibt es keinen Startknopf, dazu den Wächter `PhotoSearchGate`.
- **Kern** `src/core/ai/photo-search.ts`:
  - gpt-4o-mini-Beschreibung mit demselben Auftrag wie die Artikelfotos, dann `text-embedding-3-small`, dann Kosinus gegen die vorhandenen Float16-Embeddings.
  - Die **20 ähnlichsten** Artikel; darin verfügbare zuerst, verkaufte danach, markiert mit **SOLD**.
  - Artikel ohne Embedding werden gezählt, aber nicht neu berechnet.
- **Anzeige:** Treffer als bestehende Detailkarte `ProductHoverCard` mit Ähnlichkeit in %. Klick öffnet den Artikel.
- **Nichts gespeichert:** Kundenfoto, Beschreibung und Suchvektor leben nur im Dialog.
- **Kosten:** zwei Aufrufe je Suche, keine automatische KI-Nachprüfung. Gezählt als `photo_search_description` / `photo_search_embedding` im KI-Zählwerk (Einstellungen → AI), etwa 0,0035 USD je Suche.
- **Fehler:**
  - KI-Fehler, fehlender Schlüssel und ungeeignetes Bild ergeben eine klare Meldung, kein Teilergebnis.
  - Bei Abbruch wird nichts angezeigt und nichts gemeldet.
- **PC2:**
  - Der Knopf ist gesperrt, Hinweis „Search by Photo is only available on the main computer.“ Grund: Der PC2 erhält die Artikelliste ohne Vektoren (seit v0.8.116).
  - Der alte PC2 v0.8.101 ist unberührt: kein neuer Befehl, kein Protokollwechsel.
  - Fotosuche am PC2 über den Primary wäre ein eigener Schritt: neue Primary-Route, Rang dort.
- **Tests:**
  - `test/ai-opt/photo-search.test.ts` 26/0, KI gestubbt;
  - E2E `ai-opt-ui` Block P4, simulierte KI.

## Nachtrag v0.8.119: Search by Photo am PC2 (Owner-Freigabe 01.12.2026)

Der Abschnitt „PC2: Knopf gesperrt“ oben ist überholt. Der PC2 hat jetzt dieselbe Bedienung, und die Suche läuft über den Primary.

- **Fernweg** `products.by_photo.get`: eine Auskunft (`.get`) über `/api/command`, mit JWT-Anmeldung und 50-MB-Grenze aller `/api`-Routen. Drei Aktionen:
  - `start {searchId, image}` antwortet sofort.
    - Die KI läuft am Primary im Hintergrund. So hält die Suche den gemeinsamen Leseabschnitt nicht Sekunden lang, und Buchungen warten nicht.
    - Das Foto: nur JPEG/PNG/WebP als Data-URL, höchstens 8 Mio. Zeichen. Der PC2 verkleinert vorher auf ≤ 1.600 px.
  - `status {searchId}` liefert den Fortschritt, am Ende das Ergebnis. Danach ist der Auftrag vergessen.
  - `cancel {searchId}` bricht ab: Das AbortSignal reicht bis in die KI-Anfrage am Primary.
- **Bindung:** Benutzer und Filiale kommen aus dem geprüften Token. Nur der Absender sieht und bricht seine Suche ab. Verglichen werden nur Artikel seiner Filiale.
- **Grenzen:** unbekannte Aktion oder unbekanntes Feld wird abgewiesen, die Kennung muss eine UUID sein, eine Kennung gilt nur einmal.
- **Eine Suche gleichzeitig am Primary** (`PHOTO_SEARCH_GATE`), gemeinsam für lokal und PC2. Eine zweite bekommt `PHOTO_SEARCH_BUSY`.
- **Verfall:** Nicht abgeholte Aufträge verfallen nach 2 Minuten, laufende spätestens nach 5. Der PC2 bricht nach 3 Minuten mit einer klaren Meldung ab.
- **Übertragung:**
  - Hin geht nur das Kundenfoto.
  - Zurück gehen nur Artikel-ID, Ähnlichkeit und „verkauft“, höchstens 20 Treffer. Der PC2 nimmt nur diese Form an.
  - Nie Vektoren, Beschreibungen oder der Schlüssel.
  - KI-Fehler werden als allgemeiner Code gemeldet, ohne rohe Anbieter-Meldung.
- **Kosten:** nur im Zählwerk des Primary (`photo_search_*`), genau einmal. Der PC2 fragt keine KI und zählt nichts.
- **Nichts gespeichert:** Das Foto liegt nur im Speicher des Auftrags. Auskünfte haben keinen durablen Nachweis.
- **Alter PC2 v0.8.101:** unberührt. Er kennt den Knopf nicht, alle bisherigen Befehle sind unverändert. Die Zulassungsliste in Rust wächst um genau einen Namen (223), am Listenende.
- **Rechte:** wie am Primary-Bildschirm. Jeder angemeldete Benutzer darf suchen, es gibt kein eigenes Leserecht (siehe `READ_PERMISSIONS`).
- **Tests:**
  - `test/ai-opt/photo-search-remote.test.ts` 37/0;
  - `photo-search` 26/0;
  - Node-Sweep 364/364;
  - cargo `bridge` 44/0;
  - E2E `ai-opt-ui` P4-9 bis P4-16 (PC2) und ein Lauf mit dem alten PC2.
