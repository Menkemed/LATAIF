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
- Primary: eine lesende Abfrage `cardThumbsFor` (dieselbe Regel wie die PC2-Liste).
- PC2: der Verweis `cardThumbs` aus `store.products.get`; es gibt keine zusätzliche Anfrage.
- Ein älterer Primary liefert keine Verweise; dann zeigt PC2 die Karte wie bisher.
- Nur lesend: keine Schreibvorgänge, keine Schemaänderung.

## Code
- `src/core/products/product-models-view.ts`: `variantImageSegments`
- `src/hooks/useProductImageKeys.ts`
- `src/components/products/models/ModelCard.tsx`: `VariantGallery`
- Aufruf: `src/pages/watches/WatchList.tsx`

## Prüfungen
- `node test/products/variant-image-segments.test.ts`: 10/0
- E2E Primary + PC2 auf einer Kopie der Sicherung `2026-12-07_nach-v0.8.127`, Script im Scratchpad: `v0128/gallery-e2e.mjs`. Ablauf:
  - Kopie von DB und Medien in den Testordner; das Testpasswort steht nur in der Kopie; die Server-DB wird frisch angelegt.
  - Vintage Flower: 6 Fotos. Love: gleiches Foto, bleibt bei einem Bild.
  - Fensterbreite 1500 und 1000 px.
  - Hover mit echter Maus auf jedes Mini-Bild.
  - Klick auf ein Mini-Bild und auf das große Bild.
  - Mausrad-Scroll in der Leiste.
