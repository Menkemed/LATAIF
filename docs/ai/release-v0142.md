# Release v0.8.142 (18.12.2026)

## Inhalt (alle bisher unveröffentlichten Korrekturen)
- `366abb93` New Purchase: aufklappbarer Details-Bereich wie Rechnung (`LineProductDetails`) für New Item, Variant und Existing;
  graue Kurzzeile (`PurchaseLineDetail`) in New Purchase entfernt; Name und SKU bleiben. Edit Purchase/Purchase Detail behalten die Kurzzeile.
- `321119ee` Purchase Details: Artikelbild je Zeile neben dem Produktnamen (`CollectionProductThumb`, Platzhalter ohne Foto).
- Nur Anzeige; Speicher- und Buchungslogik unverändert. Kein neues Schema.

## Tests (Nachweise übernommen, kein Volllauf)
- Übernommen aus v0.8.139–v0.8.141 (`docs/ai/release-v0139.md` … `release-v0141.md`), unberührt.
- TS-Gate `tsconfig.app.json` grün.
- Node gezielt grün: purchase-add-variant 46/0 (Pin H4a neu), b23-sec-a-permissions 121/0, purchase-payments 17/0, order-contract-pins 72/0,
  order-purchase-parity 177/0, masterdata-parity 91/0, pp12-images 58/0, customer-supplier-role 82/0, sku-improvements 48/0,
  b23-purchase-offset 91/0, payment-method-change 387/0, purchase-payment-date 28/0, payables-parity 202/0, purchase-parity 204/0.
- E2E `purchase-add-variant-ui` (Primary+PC2, echte Maus) auf 321119ee (Client 4251d754…, Primary 79d2712f…): 41/0 —
  6b Details aufklappbar (New Item + Existing, keine Kurzzeile), 6b Purchase Details Bildfeld je Zeile + echtes Einkaufsfoto geladen.
  Vorlauf auf 366abb93: 40/0.
- Preview: New Purchase Existing + New Item (Rolex, alle Felder) mit echter Maus aufgeklappt; Purchase Details Bildfeld sichtbar
  (Web-Preview speichert keine Fotos — RECORD_IMAGE_NOT_STORED erwartet, daher Foto-Nachweis per E2E).

## Release-Build (Staging `E:\software\lataif\release-staging\v0.8.142`)
- Build-Commit `77f0895f` „v0.8.142: Version + Release Notes".
- Setup `LATAIF_0.8.142_x64-setup.exe` 18 281 658 Byte, SHA-256 `b19d02f62772a7b563e832d01fb3c29170c7042e9f748da1259357f61c720e6e`;
  `.sig` `df4b17a6…`; `latest.json` `cbbd5a59…` (ohne BOM, Signatur = .sig).
- Updater-Signatur gültig (6C3EE2144C0C6F91), Gegenprobe abgelehnt; Setup- und Programmversion 0.8.142; `lataif.exe` `f5498860…`;
  keine E2E-Werkzeuge; Frontend 311/311 eingebettet. Programm nicht gestartet.

## Veröffentlichung, Installation, Abschluss (18.12.) — KANONISCH ABGESCHLOSSEN
- Veröffentlicht: origin/main Fast-Forward 926e8071 → be9778a3; annotierter Tag `v0.8.142` → `77f0895f`; GitHub Release öffentlich,
  Latest, 3 Assets; Downloads byte-gleich Staging. Installer in `E:\LATAIF\Installer\v0.8.142` (SHA b19d02f6… gleich).
- Sicherung `2026-12-18_vor-v0.8.142` E:+F: ok (2791 Dateien, 2216 Medien, beide DB ok); Probe install-0142 -Probe grün.
- Installation Primary (`/S /UPDATE`, UAC durch Owner): ExitCode 0, 0.8.141 → 0.8.142, Registrierung „LATAIF 0.8.142" `E:\LATAIF\App`;
  Daten nach Installation byte-gleich Sicherung (lataif.db 31beb9a8…, Server efb69a51…).
- Erststart durch Owner ok; Nachprüfung `nach-install-0142.cjs` bei laufender App (nur lesend, Kopie): 34/0 — Start änderte nur
  categories.updated_at 1× und products.days_in_stock 1×, keine fachliche Änderung.
- Sicherung `2026-12-18_nach-v0.8.142` E:+F: ok (2791 Dateien, 2216 Medien, beide DB ok).
- Offen: PC2 auf 0.8.142 separat (vorher Ausgangskorb prüfen; PC2-Produktion nicht von hier verändert).
