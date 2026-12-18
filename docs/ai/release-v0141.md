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
