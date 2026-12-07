# Collections — Modellkarte mit Mini-Bildern (v0.8.128)

Owner-Freigabe 07.12.2026: Variante D („großes Bild + Mini-Bilder“). Die Varianten A/B (geteilt gerade/schräg) und C (Mosaik) wurden geprüft und verworfen. Es gibt keine Umschaltung.

## Regel
- **Wann:** Die verfügbaren Stücke eines Modells (in_stock, consignment, offered) haben mindestens **zwei verschiedene Fotos**. Sonst bleibt die Karte wie bisher, mit einem Bild.
- **Verschieden:** Die Fotokennung ist der Speicherschlüssel des Hauptbilds (Inhalts-Hash) bzw. das Altbild (`products.images[0]`).
  - Gleiches Foto (auch unter anderer Medien-ID) erscheint nur einmal; es zählt das erste Stück in Größenfolge.
  - Stücke ohne Foto zählen nicht, verkaufte auch nicht.
- **Anzeige:** im bisherigen Bildbereich (180 px). Die Kartengröße, Varianten-Chips, Preise und Bestandszahlen bleiben unverändert.
  - groß: das gezeigte Stück, vollständig (`contain`);
  - darunter mittig seine Bezeichnung: die Description (z. B. „Pink stone“), sonst Größe · Karat;
  - darunter je Foto ein Mini-Bild (44 px); das aktive hat einen schwarzen Rahmen.
- **Viele Varianten:** Die Leiste scrollt waagrecht, ohne sichtbare Scrollleiste. Das Mausrad über der Leiste schiebt sie seitwärts; die Seite scrollt dabei nicht mit.
- **Maus und Klick:**
  - Maus auf ein Mini-Bild: dieses Stück wird groß gezeigt.
  - Klick auf ein Mini-Bild oder auf das große Bild: öffnet genau dieses Stück (`/collection/<id>`).
  - Klick auf den Rest der Karte: öffnet wie bisher das Modell (den Vertreter).

## Primary und PC2
- Primary: eine schlanke lesende Abfrage `mainImageKeysFor` (`src/core/media/card-thumbs.ts`), nur für die Mitglieder der sichtbaren Modellkarten und ohne Vorschau-Suche. Filter und Bildreihenfolge sind dieselben wie bei `cardThumbsFor`, also liefert sie dasselbe Hauptbild. Auf der Sicherungskopie (sql.js/WASM wie in der App) braucht sie 1–2 ms statt etwa 80 ms. Für alle 39 Modell-Mitglieder liefert sie denselben Schlüssel, keine Abweichung.
- PC2: der Verweis `cardThumbs` aus `store.products.get`; es gibt keine zusätzliche Anfrage.
- Ein älterer Primary liefert keine Verweise; dann zeigt PC2 die Karte wie bisher.
- Nur lesend: keine Schreibvorgänge, keine Schemaänderung.

## Code
- `src/core/products/product-models-view.ts`: `variantImageSegments`
- `src/hooks/useProductImageKeys.ts`
- `src/components/products/models/ModelCard.tsx`: `VariantGallery`
- Aufruf: `src/pages/watches/WatchList.tsx`

## Prüfungen
- `node test/products/variant-image-segments.test.ts`: 11/0
- `node test/e2e/collections-model-gallery.e2e.mjs` (nach dem E2E-Build von Primary und Client): 45/0, Primary und PC2.
  - Testdaten mit echten Fotos über den Fernweg: 8 Stücke, 7 verschiedene Fotos; Stück 8 hat dasselbe Foto wie Stück 1, aber eine andere Medien-ID. Dazu ein Modell mit nur einem Foto.
  - Fensterbreite 1500 und 1000 px.
  - Hover mit echter Maus auf jedes Mini-Bild, auch nachdem das Ziel per Mausrad ins Bild gescrollt wurde.
  - Klick auf ein Mini-Bild und auf das große Bild.
  - Das Mausrad schiebt die Leiste, die Seite bleibt stehen.
- Sichtprüfung zusätzlich mit „Vintage Flower“ auf einer Kopie der Sicherung `2026-12-07_nach-v0.8.127` (Primary und PC2).
- Hover-Ausreißer vom 07.12. (ein Lauf 43/1: Primary, 1000 px, Mini-Bild 6 zeigte nach 250 ms noch Stück 5):
  - Nicht reproduziert: Die Diagnose fuhr 40 Mini-Bilder an, mit Sprung- und Rad-Scrollen gemischt. Mauspunkt, Anzeige nach 250 ms und nach 1 s waren 40/40 richtig. Das Repo-E2E lief 10/10 je Breite und Rechner.
  - Codepfad: Die Anzeige ändert sich nur durch `onMouseEnter` oder einen Klick. Es gibt keinen Timer und keinen Rücksetzer, und ein Neuaufbau der Karte würde auf Stück 1 zurückspringen, nicht auf 5.
  - Gefunden und behoben: Die Fotoabfrage am Primary lief synchron bei jeder Listenänderung und dauerte 80–136 ms (sql.js, ganze Filiale mit Vorschau-Suche). Jetzt sind es 1–2 ms. Dass sie den Ausreißer verursacht hat, ist nicht nachgewiesen.
  - Ein Klick öffnet immer das angeklickte Stück, unabhängig vom Hover-Zustand.
