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
- PASS — model card gallery: 11 passed, 0 failed: 11/0
- e2e preflight ok — isolated binary (4 markers), com.lataif.app.e2e, port 3011, preseeded root 6a5f8c28-2358-4552-8964-86fe172b00af
  ✓ SETUP Primary antwortet auf dem Netz
  ✓ SETUP Anmeldung am Primary-Server (200)
  ✓ SETUP 10 Artikel mit Fotos angelegt ([])
  ✓ SETUP Modell gruppiert (8 Stücke, 200)
  ✓ SETUP Modell gruppiert (2 Stücke, 200)
  ✓ SETUP Stück 1 und 8 haben dasselbe Foto unter verschiedenen Medien-IDs; 7 verschiedene Fotos; das Ein-Foto-Modell teilt eines
── Primary
  ✓ PRIMARY 1500px: Modellkarte zeigt großes Bild + Mini-Bilder
  ✓ PRIMARY 1500px: 7 Mini-Bilder in Größenfolge, Stück 8 (gleiches Foto wie Stück 1) nur einmal
  ✓ PRIMARY 1500px: alle Fotos geladen (7 Mini + 1 groß)
  ✓ PRIMARY 1500px: Bildbereich 180 px, Mini 44 px, Leiste 54 px ohne sichtbare Scrollleiste, waagrecht scrollbar (überläuft)
  ✓ PRIMARY 1500px: Mausrad über der Leiste schiebt sie seitwärts (6 px), die Seite bleibt stehen
  ✓ PRIMARY 1500px: Modell mit nur einem Foto bleibt wie bisher (ein Bild, keine Mini-Bilder)
  ✓ PRIMARY 1500px: Maus auf jedes Mini-Bild (auch nach Rad-Scrollen) zeigt genau dieses Stück groß, Bezeichnung mittig darunter, nur es schwarz umrandet (10/10)
  ✓ PRIMARY 1500px: Klick auf Mini-Bild öffnet genau dieses Stück (Green malachite)
  ✓ PRIMARY 1500px: Klick auf großes Bild öffnet genau dieses Stück (Red 10 motif)
  ✓ PRIMARY 1000px: Modellkarte zeigt großes Bild + Mini-Bilder
  ✓ PRIMARY 1000px: 7 Mini-Bilder in Größenfolge, Stück 8 (gleiches Foto wie Stück 1) nur einmal
  ✓ PRIMARY 1000px: alle Fotos geladen (7 Mini + 1 groß)
  ✓ PRIMARY 1000px: Bildbereich 180 px, Mini 44 px, Leiste 54 px ohne sichtbare Scrollleiste, waagrecht scrollbar (überläuft)
  ✓ PRIMARY 1000px: Mausrad über der Leiste schiebt sie seitwärts (120 px), die Seite bleibt stehen
  ✓ PRIMARY 1000px: Modell mit nur einem Foto bleibt wie bisher (ein Bild, keine Mini-Bilder)
  ✓ PRIMARY 1000px: Maus auf jedes Mini-Bild (auch nach Rad-Scrollen) zeigt genau dieses Stück groß, Bezeichnung mittig darunter, nur es schwarz umrandet (10/10)
  ✓ PRIMARY 1000px: Klick auf Mini-Bild öffnet genau dieses Stück (Green malachite)
  ✓ PRIMARY 1000px: Klick auf großes Bild öffnet genau dieses Stück (Red 10 motif)
  ✓ SETUP PC2 ohne Datenbank verbunden und angemeldet
── PC2
  ✓ PC2 1500px: Modellkarte zeigt großes Bild + Mini-Bilder
  ✓ PC2 1500px: 7 Mini-Bilder in Größenfolge, Stück 8 (gleiches Foto wie Stück 1) nur einmal
  ✓ PC2 1500px: alle Fotos geladen (7 Mini + 1 groß)
  ✓ PC2 1500px: Bildbereich 180 px, Mini 44 px, Leiste 54 px ohne sichtbare Scrollleiste, waagrecht scrollbar (überläuft)
  ✓ PC2 1500px: Mausrad über der Leiste schiebt sie seitwärts (6 px), die Seite bleibt stehen
  ✓ PC2 1500px: Modell mit nur einem Foto bleibt wie bisher (ein Bild, keine Mini-Bilder)
  ✓ PC2 1500px: Maus auf jedes Mini-Bild (auch nach Rad-Scrollen) zeigt genau dieses Stück groß, Bezeichnung mittig darunter, nur es schwarz umrandet (10/10)
  ✓ PC2 1500px: Klick auf Mini-Bild öffnet genau dieses Stück (Green malachite)
  ✓ PC2 1500px: Klick auf großes Bild öffnet genau dieses Stück (Red 10 motif)
  ✓ PC2 1000px: Modellkarte zeigt großes Bild + Mini-Bilder
  ✓ PC2 1000px: 7 Mini-Bilder in Größenfolge, Stück 8 (gleiches Foto wie Stück 1) nur einmal
  ✓ PC2 1000px: alle Fotos geladen (7 Mini + 1 groß)
  ✓ PC2 1000px: Bildbereich 180 px, Mini 44 px, Leiste 54 px ohne sichtbare Scrollleiste, waagrecht scrollbar (überläuft)
  ✓ PC2 1000px: Mausrad über der Leiste schiebt sie seitwärts (120 px), die Seite bleibt stehen
  ✓ PC2 1000px: Modell mit nur einem Foto bleibt wie bisher (ein Bild, keine Mini-Bilder)
  ✓ PC2 1000px: Maus auf jedes Mini-Bild (auch nach Rad-Scrollen) zeigt genau dieses Stück groß, Bezeichnung mittig darunter, nur es schwarz umrandet (10/10)
  ✓ PC2 1000px: Klick auf Mini-Bild öffnet genau dieses Stück (Green malachite)
  ✓ PC2 1000px: Klick auf großes Bild öffnet genau dieses Stück (Red 10 motif)
  ✓ PC2 hat keine eigene Geschäftsdatenbank
  ✓ ISOLATION fremde lataif.exe unberührt

PASS — collections model gallery: 45 passed, 0 failed (nach dem E2E-Build von Primary und Client): 45/0, Primary und PC2.
  - Testdaten mit echten Fotos über den Fernweg: 8 Stücke, 7 verschiedene Fotos; Stück 8 hat dasselbe Foto wie Stück 1, aber eine andere Medien-ID. Dazu ein Modell mit nur einem Foto.
  - Fensterbreite 1500 und 1000 px.
  - Hover mit echter Maus auf jedes Mini-Bild, auch nachdem das Ziel per Mausrad ins Bild gescrollt wurde.
  - Klick auf ein Mini-Bild und auf das große Bild.
  - Das Mausrad schiebt die Leiste, die Seite bleibt stehen.
- Sichtprüfung zusätzlich mit „Vintage Flower“ auf einer Kopie der Sicherung  (Primary und PC2).
- Hover-Ausreißer vom 07.12. (ein Lauf 43/1: Primary, 1000 px, Mini-Bild 6 zeigte nach 250 ms noch Stück 5):
  - Nicht reproduziert: Die Diagnose fuhr 40 Mini-Bilder an, mit Sprung- und Rad-Scrollen gemischt. Mauspunkt, Anzeige nach 250 ms und nach 1 s waren 40/40 richtig. Das Repo-E2E lief 10/10 je Breite und Rechner.
  - Codepfad: Die Anzeige ändert sich nur durch  oder einen Klick. Es gibt keinen Timer und keinen Rücksetzer, und ein Neuaufbau der Karte würde auf Stück 1 zurückspringen, nicht auf 5.
  - Gefunden und behoben: Die Fotoabfrage am Primary lief synchron bei jeder Listenänderung und dauerte 80–136 ms (sql.js, ganze Filiale mit Vorschau-Suche). Jetzt sind es 1–2 ms. Dass sie den Ausreißer verursacht hat, ist nicht nachgewiesen.
  - Ein Klick öffnet immer das angeklickte Stück, unabhängig vom Hover-Zustand.
