# Release v0.8.141 (18.12.2026)

## Inhalt
- Einzige Änderung gegenüber v0.8.140: `ad77d709` — Consignor-Seite (`src/pages/consignors/ConsignorDetail.tsx`), Tabelle Consignments:
  Produkt-Hover (Foto, Artikeldetails) über dem Produktnamen, dieselbe Komponente `ProductTitleHover` wie die Consignment-Liste.
  Nur Anzeige; Klick auf die Zeile öffnet die Consignment wie bisher. Kein neues Schema.

## Tests (Nachweise übernommen, kein Volllauf)
- Übernommen aus v0.8.139/v0.8.140 (`docs/ai/release-v0139.md`, `release-v0140.md`), unberührt.
- Zu ad77d709: TS-Gate `tsconfig.app.json` grün; `test/r6b/safety-existing-commands.test.ts` (einziger Test mit Bezug auf ConsignorDetail) 95/0;
  Preview `/consignors/pv-c` mit echter Maus: Hover-Karte erscheint über dem Produktnamen.

## Release-Build (Staging `E:\software\lataif\release-staging\v0.8.141`)
- Build-Commit `9facfb80` „v0.8.141: Version + Release Notes".
- Setup `LATAIF_0.8.141_x64-setup.exe` 18 279 486 Byte, SHA-256 `27611443d30ad50685ae5ff4ad8fda976a6951c052a57e9083a1234c2bcee47d`;
  `.sig` `0dc4470a…`; `latest.json` `4828469a…` (ohne BOM, Signatur = .sig).
- Updater-Signatur gültig (6C3EE2144C0C6F91), Gegenprobe abgelehnt; Setup- und Programmversion 0.8.141; `lataif.exe` `aa9dbcdf…`;
  keine E2E-Werkzeuge; Frontend 311/311 eingebettet. Programm nicht gestartet.

## Veröffentlichung, Installation, Abschluss (18.12.) — KANONISCH ABGESCHLOSSEN
- Veröffentlicht: origin/main Fast-Forward 53d0c804 → 1e9c03fe; annotierter Tag `v0.8.141` → `9facfb80`; GitHub Release öffentlich,
  Latest, 3 Assets; Downloads byte-gleich Staging. Installer in `E:\LATAIF\Installer\v0.8.141` (SHA 27611443… gleich).
- Sicherung `2026-12-18_vor-v0.8.141` E:+F: ok (2782 Dateien, 2207 Medien, beide DB ok); Probe install-0141 -Probe grün.
- Installation Primary (`/S /UPDATE`, UAC durch Owner): ExitCode 0, 0.8.140 → 0.8.141, Registrierung „LATAIF 0.8.141" `E:\LATAIF\App`;
  Daten nach Installation byte-gleich Sicherung (lataif.db bcd5c40b…, Server 83fd5494…).
- Erststart durch Owner ok; Nachprüfung `nach-install-0141.cjs` bei laufender App (nur lesend, Kopie): 34/0 — Start änderte nur
  categories.updated_at 1×, keine fachliche Änderung, Hauptbuch ausgeglichen, Ausgangskorb leer, LATAIF-AKTIV.lock gehalten.
- Sicherung `2026-12-18_nach-v0.8.141` E:+F: ok (2782 Dateien, 2207 Medien, beide DB ok).
- Offen: PC2 auf 0.8.141 separat (vorher Ausgangskorb prüfen; PC2-Produktion nicht von hier verändert).
