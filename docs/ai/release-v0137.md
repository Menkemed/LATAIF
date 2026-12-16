# Release-Vorbereitung v0.8.137 (16.12.2026) — V0137_RELEASE_READY, nicht veröffentlicht

Owner-Freigabe „V0.8.137 — RELEASE PREPARATION". Kein Push, kein Tag, keine Veröffentlichung, keine Installation.

## Build-Quelle

- `356143d1` „v0.8.137: Version + Release Notes" (package.json/-lock, tauri.conf.json, Cargo.toml/.lock,
  `RELEASE_NOTES_v0.8.137.md`) auf `fix/kleine-korrekturen-0136`; Vorfahr: Tag `v0.8.136` (`d4e928e4`).
- Produktänderungen seit v0.8.136 (einzige Dateien unter `src`, `src-tauri/src`, `server`):
  - `a0eaeb25` F-SYNC-REV — eigenes Echo senkt nie die Fassung (`own-echo.ts`, `sync-service.ts`).
  - `032af18a` Inventur mit Filter schickt nur sichtbare Entscheidungen (`StockCheckInventoryModal.tsx`).
  - `48922d92` Consignment-Detail zeigt beim Laden „Loading…" (`ConsignmentDetail.tsx`, `consignmentStore.ts`).
- Dazu `9ae571dd` (nur Debug-Profil, Release-Profil unverändert). Kein neues Schema, keine Änderung an Hauptbuch,
  VAT, NBR-Export.
- Nicht übernommen (kein bestätigter Produktfehler für dieses Release): `feature/customer-account`, `wip/*`,
  `release-0885-alt`. `fix/sales-metrics-vat` ist inhaltlich seit v0.8.135 enthalten.

## F-SYNC-REV — Feldwerte

Frage: Überschreibt ein altes eigenes Echo neuere Feldwerte, wenn die höhere lokale Fassung erhalten bleibt?
Nein. Der Fix ändert nur die Fassung, nie, welcher Inhalt angewendet wird:

- Kind-Trigger (`order_lines`, `order_payments`, `repair_lines` …) ändern am Kopf ausschließlich `revision`
  (`database.ts`), keine Feldwerte.
- Jede eigene Feldänderung am Kopf erzeugt einen eigenen Changelog-Eintrag; ein älteres eigenes Echo ist damit
  `own-superseded` und wird übersprungen (I1-Regel, unverändert).
- Nachweis `test/b2-sync/f-sync-rev-own-echo.test.ts` 12/0 (`9cd16eda`): altes Echo nach späterer Feldänderung
  übersprungen, Wert bleibt; Echo der neuesten Änderung trägt denselben Wert, Fassung bleibt; wiederholt und nach
  Neustart unverändert. Negativkontrolle alter Code: 6 rot.
- E2E: `custom-order-pc2` 3/3 und alle 147 Suiten nach dem Fix grün (`docs/ai/test-regression-2026-12-16.md`).

## Migrationsprobe v0.8.136 → v0.8.137

Isolierte Kopie der Sicherung `2026-12-14_nach-v0.8.136` (nur `lataif.db`, Hash = Manifest), E2E-Build von
`356143d1`, Erst- und Zweitstart: **36/2**, beide Abweichungen erwartet:

- Beim Erststart entfernt die automatische Bereinigung (C1, seit v0.8.134, `ingest-job-retention.ts` seit v0.8.136
  unverändert) 19 erledigte Foto-Aufträge (`media_ingest_jobs`, Zustand `ready`, alle > 30 Tage, jüngster 15.11.).
  Das tut die installierte v0.8.136 bei jedem Start ebenso. Am 13.12. (Probe v0.8.136) war noch keiner 30 Tage alt.
  Kein Foto, keine Verknüpfung, keine Generation, kein Blob betroffen; 2 geschützte Aufträge bleiben.
- Sonst: keine fachliche Zeile neu, weg oder geändert (alle Geschäftstabellen — Rechnungen, Zahlungen, Hauptbuch,
  Lager, VAT-Daten); Hauptbuch-Salden gleich; `final_issued_at` 50/112 gleich; Approval-Transfers (32) gleich;
  Medien gleich; keine neue Tabelle/Spalte; `sync_changelog`/`audit_log` byte-gleich; Zweitstart ohne jede Änderung;
  Quelle byte-gleich.
- VAT und NBR-Export: kein Code geändert seit v0.8.136 und Daten unverändert → gleiche Ausgabe; Node-Gates
  (VAT-Konsistenz 51/0, NBR-Menge, Sweep 403/403) grün auf dem Stand der Regression.

## Release-Build (Staging `E:\software\lataif\release-staging\v0.8.137`)

- Setup `LATAIF_0.8.137_x64-setup.exe` 18 256 528 Byte, SHA-256 `4422e86e7a559000…`; `.sig` `7930d467…`;
  `latest.json` `fbfe2b80…` (ohne BOM, Signatur = .sig, URL → v0.8.137); `SHA256SUMS.txt`, `BUILD-INFO.txt`.
- Updater-Signatur gültig (Schlüssel 6C3EE2144C0C6F91), Gegenprobe (1 Byte geändert) abgelehnt.
- `lataif.exe` 0.8.137, SHA-256 `2e46b54b…`; keine E2E-Werkzeuge; Frontend 311/311 eingebettet, dist direkt davor gebaut.
- Programm nicht gestartet (Normalmodus öffnet Produktionsdaten).

## Offen (ausdrücklich dokumentiert, kein bestätigter Produktfehler)

- `image-store-migration` „A Mobile: am Primary übernommen" einmal verzögert (Wiederholung 87/0); Handy-Eingang nutzt
  den geänderten Code nicht; Ursache nicht belegt, Diagnose ab `1fcf6693`. Siehe `test-regression-2026-12-16.md`.
- `CLEAN_TEST_BASELINE_READY` nicht gesetzt; Nachweis ist `TARGETED_REGRESSION_GREEN`.
- Vor Installation: Sicherung vor-v0.8.137 (E:+F:); PC2 bleibt aus bis Update (vorher Ausgangskorb prüfen).
