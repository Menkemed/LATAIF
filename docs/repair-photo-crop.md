# Repairs — Foto zuschneiden (für v0.8.129)

Owner-Entscheidung 08.12.2026, Muster mit echtem Reparaturfoto freigegeben.

## Regel
- **Wo:** nur New Repair und Edit Repair. Alle anderen Foto-Felder bleiben unverändert (`ImageUpload` ohne `crop`).
- **Wann:** Für jedes neu gewählte Foto (Datei, Ziehen und Ablegen, Kamera) öffnet sich vor dem Übernehmen „Crop photo“. An jedem vorhandenen Foto gibt es zusätzlich den Knopf „Crop photo“.
- **Bedienung:**
  - Mausrad oder Schieberegler zoomt (100–500 %).
  - Ziehen verschiebt den Ausschnitt, ein Doppelklick oder „Reset“ setzt zurück.
  - Formate: Square (Vorgabe), Portrait 3:4, Free (ganzes Foto).
  - Rechts „Saved as“ zeigt live genau den Ausschnitt, der gespeichert wird, mit Pixelgröße.
- **Knöpfe:**
  - „Apply“ übernimmt nur den Ausschnitt.
  - „Without cropping“ nimmt das Foto unverändert. Bei einem vorhandenen Foto ändert es nichts.
  - × oder Esc bricht ab. Ein neues Foto wird dann nicht übernommen, ein vorhandenes bleibt unverändert. Esc schließt nur den Zuschnitt, nicht New Repair.
- **Gespeichert** wird nur der Ausschnitt; eine Originaldatei bleibt nicht zusätzlich erhalten. Er läuft durch denselben Normalisierer (`captureImage`) und dieselbe Bildspeicherung und Synchronisation wie jedes Repair-Foto, auf Primary und PC2 gleich.
- **Vorhandenes Foto:** Der Platz wird erst beim Speichern (Save) ersetzt. „Cancel“ beim Bearbeiten verwirft den Zuschnitt und lädt die gespeicherten Fotos neu. Diese Korrektur gilt auch für das bisherige „Replace“: Vorher blieb das ersetzte Bild bis zum Neuladen sichtbar.
- Es gibt keine Datenbankänderung und keine Migration.

## Code
- `src/components/media/CropDialog.tsx` (neu)
- `src/components/ui/ImageUpload.tsx`: Eigenschaft `crop`, standardmäßig aus
- `src/pages/repairs/RepairList.tsx` (New) und `src/pages/repairs/RepairDetail.tsx` (Edit, Cancel lädt die Fotos neu): `crop`

## Prüfung
`node test/e2e/repair-photo-crop.e2e.mjs` (nach dem E2E-Build von Primary und Client) prüft Primary und PC2 mit echter Maus und Tastatur:
- New mit drei Fotos (zuschneiden, ohne Zuschnitt, Esc)
- Edit: Abbrechen, „Without cropping“, Apply mit Cancel, Apply mit Save (ersetzt genau den Platz)
- PC2: New und Edit (vorhandenes Foto zuschneiden, neues Foto mit Zuschnitt), gespeichert am Primary, PC2 ohne eigene Datenbank
- dass nur die Repair-Dateien `crop` setzen

Lauf am 08.12.: 47/48; rot war nur eine fehlerhafte Regex in dieser statischen Prüfung. Sie ist ersetzt, der Scan liefert genau die beiden Repair-Dateien.
