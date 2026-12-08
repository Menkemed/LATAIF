# Repairs — Foto zuschneiden (für v0.8.129)

Owner-Entscheidung 08.12.2026, Muster mit echtem Reparaturfoto freigegeben.

**Status: technisch abgeschlossen** (Owner-Freigabe 08.12.2026, Stand `6b1f8288`: E2E 65/65, TS-Gate und `git diff --check` grün). Enthalten in **v0.8.129** (Release Notes `RELEASE_NOTES_v0.8.129.md`).

## Regel
- **Wo:** nur New Repair und Edit Repair. Alle anderen Foto-Felder bleiben unverändert (`ImageUpload` ohne `crop`).
- **Wann:** Für jedes neu gewählte Foto (Datei, Ziehen und Ablegen, Kamera) öffnet sich vor dem Übernehmen „Crop photo“. An jedem vorhandenen Foto gibt es zusätzlich den Knopf „Crop photo“.
- **Bedienung:**
  - Mausrad oder Schieberegler zoomt (100–500 %).
  - Ziehen verschiebt den Ausschnitt, ein Doppelklick oder „Reset“ setzt zurück.
  - Formate: Square (Vorgabe), Portrait 3:4, Original ratio (Seitenverhältnis des Fotos; bei 100 % das ganze Foto, mit Zoom ein Ausschnitt in diesem Verhältnis).
  - Rechts „Saved as“ zeigt live genau den Ausschnitt, der gespeichert wird. Es gibt keine Pixelangabe: Die Endgröße legt erst die Normalisierung fest.
- **Knöpfe:**
  - „Apply“ übernimmt nur den Ausschnitt.
  - „Without cropping“ nimmt das Foto unverändert. Bei einem vorhandenen Foto ändert es nichts.
  - × oder Esc bricht ab. Ein neues Foto wird dann nicht übernommen, ein vorhandenes bleibt unverändert. Esc schließt nur den Zuschnitt, nicht New Repair.
- **Bildquelle (höchste verfügbare Auflösung):**
  - neue Datei: die Originaldatei;
  - Kamera: das volle Kamerabild (`CameraCapture` mit `fullResolution`, nur bei `crop`; andere Module bekommen wie bisher das normalisierte Foto);
  - vorhandenes Foto: das gespeicherte Hauptbild (Primary lokal, PC2 über `main.storageKey`), nie die Vorschau.
- **Erst zuschneiden, dann komprimieren:** Der Ausschnitt entsteht verlustfrei (PNG) in der Zielgröße des Aufnahmeprofils (längste Seite ≤ 800 px). Danach folgen nur die bestehenden Stufen:
  1. `captureImage` (JPEG);
  2. beim Speichern das Größenprofil aus `size-profile.ts` im Normalisierer (`normalize.rs`): Uhren und unbekannte Kategorie Hauptbild ≤ 60 000 B, Schmuck und Accessories ≤ 30 000 B, Vorschau ≤ 10 000 B.

  Es gibt kein zusätzliches Zwischen-JPEG. CropDialog und CameraCapture speichern selbst nichts und umgehen das Profil nicht. Die Komprimierungsregeln sind unverändert.
- **Gespeichert** wird nur der Ausschnitt; eine Originaldatei bleibt nicht zusätzlich erhalten. Bildspeicherung und Synchronisation sind dieselben wie bei jedem Repair-Foto, auf Primary und PC2 gleich.
- **Vorhandenes Foto:** Der Platz wird erst beim Speichern (Save) ersetzt. „Cancel“ beim Bearbeiten verwirft den Zuschnitt und lädt die gespeicherten Fotos neu. Diese Korrektur gilt auch für das bisherige „Replace“: Vorher blieb das ersetzte Bild bis zum Neuladen sichtbar.
- Es gibt keine Datenbankänderung und keine Migration.

## Code
- `src/components/media/CropDialog.tsx` (neu)
- `src/components/ui/ImageUpload.tsx`: Eigenschaft `crop`, standardmäßig aus
- `src/pages/repairs/RepairList.tsx` (New) und `src/pages/repairs/RepairDetail.tsx` (Edit, Cancel lädt die Fotos neu): `crop`

## Kamera
Ohne echte Webcam geprüft: Das E2E ersetzt `getUserMedia` durch einen Test-Videostrom (1920×1080). Geprüft ist damit der ganze Codepfad ab dem Videobild:
- Aufnahme in voller Auflösung;
- Zuschnitt beziehungsweise „Without cropping“;
- `captureImage`, danach das Größenprofil beim Speichern.

Eine Prüfung mit realer Webcam entfällt ausdrücklich (Owner 08.12.): Im Betrieb wird keine Webcam benutzt. Die bestehende Kamerafunktion bleibt unverändert.

## Prüfung
`node test/e2e/repair-photo-crop.e2e.mjs` (nach dem E2E-Build von Primary und Client) prüft Primary und PC2 mit echter Maus und Tastatur:
- New mit drei Fotos (zuschneiden, ohne Zuschnitt, Esc)
- Edit: Abbrechen, „Without cropping“, Apply mit Cancel, Apply mit Save (ersetzt genau den Platz)
- PC2: New und Edit (vorhandenes Foto zuschneiden, neues Foto mit Zuschnitt), gespeichert am Primary, PC2 ohne eigene Datenbank
- dass nur die Repair-Dateien `crop` setzen

Lauf am 08.12. (Stand der finalen Korrekturen): 65/0. Dazu gehören:
- Kamera auf PC2 (New, zugeschnitten) und Primary (Edit, ohne Zuschnitt);
- „Original ratio“ mit Zoom;
- keine Pixelangabe;
- gespeicherte Bytegrößen in der Datenbank des Primary:
  - ohne Kategorie: Hauptbild bis 10 369 B, Vorschau bis 4 691 B;
  - Schmuck: ein Kamerafoto mit 32 334 B vor dem Speichern wurde zu 22 863 B / Vorschau 9 474 B, das Primary-Kamerafoto zu 29 160 B / 6 744 B.

## Separates Finding (kein Release-Blocker, nicht Teil dieser Änderung)
Beim Testen beobachtet: Reines Zufallsrauschen lässt sich nicht auf 30 000 B bringen; der Normalisierer lehnt es ab (`ImageDetailInsufficient`, bestehende Regel). PC2 zeigt das als „No answer from the primary (BRIDGE_COMMAND_FAILED)“. Echte Fotos sind davon nicht betroffen. Die Meldung ist ungenau, das gilt aber schon bisher und ist hier nicht geändert.
