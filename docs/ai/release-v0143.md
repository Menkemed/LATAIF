# Release v0.8.143 (18.12.2026)

## Inhalt (alle bisher unveröffentlichten Korrekturen)
- `bfa8f087` Purchase Details: Artikelbild größer (76 px, ca. 4 Textzeilen hoch) links vom ganzen Textblock der Zeile;
  Produktspalte breiter (`3fr`). Nur Anzeige; Speicher- und Buchungslogik unverändert. Kein neues Schema.

## Tests (Nachweise übernommen, kein Volllauf)
- Übernommen aus v0.8.139–v0.8.142 (`docs/ai/release-v0139.md` … `release-v0142.md`), unberührt.
- TS-Gate `tsconfig.app.json` grün.
- Node gezielt grün: purchase-add-variant 46/0, purchase-parity 204/0, payables-parity 202/0, b23-purchase-offset 91/0.
- E2E `purchase-add-variant-ui` (Primary+PC2, echte Maus) auf bfa8f087 (Client 4f56e45b…, Primary 0da27384…): 41/0 —
  inkl. 6b Purchase Details Bildfeld je Zeile + echtes Einkaufsfoto geladen.
- Preview vom Owner abgenommen („Passt").

## Release-Build (Staging `E:\software\lataif\release-staging\v0.8.143`)
- Build-Commit `00a4a17d` „v0.8.143: Version + Release Notes".
- Setup `LATAIF_0.8.143_x64-setup.exe` 18 267 953 Byte, SHA-256 `6baea5fb3d98715e07c66face43947aeb49afbfe8749ad579e592d743e9c977d`;
  `.sig` `a46761f4…`; `latest.json` `7308522a…` (ohne BOM, Signatur = .sig).
- Updater-Signatur gültig (6C3EE2144C0C6F91), Gegenprobe abgelehnt; Setup- und Programmversion 0.8.143; `lataif.exe` `d0368964…`;
  keine E2E-Werkzeuge; Frontend 311/311 eingebettet. Programm nicht gestartet.

## Veröffentlichung, Installation, Abschluss (18.12.) — KANONISCH ABGESCHLOSSEN
- Veröffentlicht: origin/main Fast-Forward 3c2a5645 → ddbaba82; annotierter Tag `v0.8.143` → `00a4a17d`; GitHub Release öffentlich,
  Latest, 3 Assets; Downloads byte-gleich Staging. Installer in `E:\LATAIF\Installer\v0.8.143` (SHA 6baea5fb… gleich).
- Sicherung `2026-12-18_vor-v0.8.143` E:+F: ok (2791 Dateien); Probe install-0143 -Probe grün.
- Installation Primary (`/S /UPDATE`, UAC durch Owner): 0.8.142 → 0.8.143, Registrierung „LATAIF 0.8.143" `E:\LATAIF\App`;
  Daten nach Installation byte-gleich Sicherung (lataif.db 92f1c529…, Server efb69a51…). Hinweis: Skript endete mit Exit 1 nur
  beim Schreiben seines Protokolls (Datei durch Aufruf-Umleitung belegt); Nachher-Prüfungen identisch von Hand ausgeführt.
- Erststart durch Owner ok; Nachprüfung `nach-install-0143.cjs` bei laufender App (nur lesend, Kopie): 34/0.
- Sicherung `2026-12-18_nach-v0.8.143` E:+F: ok (2791 Dateien, 2216 Medien, beide DB ok).
- Offen: PC2 auf 0.8.143 separat (vorher Ausgangskorb prüfen; PC2-Produktion nicht von hier verändert).
