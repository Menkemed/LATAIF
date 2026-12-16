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

## Produktionsabschluss v0.8.137 (16.12.2026)

Owner-Freigabe „PUBLISH & PRODUCTION CLOSEOUT". Signierter Build unverändert verwendet (kein neuer Build).

### Sicherung vor der Installation
- `2026-12-16_vor-v0.8.137` auf E: (`E:\LATAIF\Manual-Backups`) und F: (`F:\LATAIF-Backups`), App geschlossen, 2766 Dateien,
  Manifeste gleich, beide Prüfungen ok (integrity_check beider Datenbanken auf temporärer Kopie).
- Sync-Server-WAL: `lataif_sync_server.db-wal` (2,2 MB, vom 15.12. 19:45) lag bei geschlossener App im Datenordner. Sie ist
  byte-gleich in beiden Sicherungen. Isolierte Kopie (Haupt- und WAL-Datei): integrity_check ok, 0 Fremdschlüsselfehler,
  Checkpoint ohne offene Seiten (Hauptdatei vollständig), 8668 Server-Changelog-Zeilen. WAL nicht verändert oder gelöscht.
  Das Installationsskript verlangt statt Abbruch nun Gleichheit von WAL/SHM mit der Sicherung.

### VAT- und NBR-Export direkt verglichen (isolierte Kopie der Sicherung vor v0.8.137)
- Vorversion (E2E-Build Stand `2e6b565e`, Steuer-/Export-Code = v0.8.136) gegen v0.8.137 (E2E-Build `356143d1`), echte Oberfläche.
- NBR 2026: 107/107 Rechnungen, 12 Monatsblätter, 287 Zeilen — Zelle für Zelle **gleich**; Zusammenfassung gleich
  (Standard net 60.91, VAT 6.09, Margin profit 4950.00, Zero-rated 64349.00 BHD). 2025: keine finalisierten Rechnungen (beide).
- VAT-Quartalsübersicht (Analytics → FINANCE): **gleich** — 2026-Q4 Output VAT 456.09, Input 0.00, Net owed 456.09;
  teilbezahlt 6 Rechnungen (offen 2 490.00 BHD, VAT 3.64).
- Werkzeug: Scratchpad `v0137/nbr-vergleich-0137.mjs`.

### Veröffentlichung
- origin/main Fast-Forward `b9229cb6` → `8a2dda1d`; annotierter Tag `v0.8.137` → Build-Commit `356143d1`.
- GitHub Release „LATAIF v0.8.137" Public Latest mit Setup, `.sig`, `latest.json` aus dem Staging.
- Öffentlicher Download byte-gleich (SHA256SUMS ok); Updater-Endpunkt `releases/latest/download/latest.json` = latest.json
  (Version 0.8.137, URL → v0.8.137); `releases/latest` → v0.8.137.

### Installation (Primary)
- `/S /UPDATE` aus `E:\LATAIF\Installer\v0.8.137` (= öffentlicher Download), ExitCode 0 (erster Versuch: Windows-Bestätigung
  nicht erteilt, nichts geändert). Version 0.8.137, Registrierung „LATAIF 0.8.137". Daten danach byte-gleich mit der Sicherung.
- Installierte `lataif.exe` SHA-256 `ec8c160b…`: gleich dem Build bis auf 3 Bytes Bundle-Typ-Marke (UNK → NSS), die der
  Bundler beim Verpacken einträgt.
- Erststart durch den Owner (16.12.).

### Nachprüfung nach Erststart (nur lesend, stabile Kopie): 29/0
- Datenbanken heil; kein neues Schema; keine fachliche Zeile neu/weg/geändert (Rechnungen, Zahlungen, Lager, VAT-Daten);
  Hauptbuch: Salden unverändert, ausgeglichen; final_issued_at 53/115 gleich; Margin-Zeilen gleich.
- Medien: 2189 Dateien gleich, Medien/Generationen unverändert, keine Wartung, keine Altbild-Umwandlung.
- Sync: Ausgangskorb leer, Cursor 8670 = Server-Ende; Changelog/Audit/Server-Changelog byte-gleich; Recovery-Spiegel wie
  Sicherung (91 Zeilen); 218 Vorgangsgruppen vollständig.
- Mobile: Handy-Eingang wie in der Sicherung (484 ready, 6 quarantined — alle vom 03.10. oder älter), Laufzeit-Bereich gesetzt.
- **Bereinigung alter Foto-Aufträge (C1)**: beim Erststart 13 Aufträge entfernt (238 → 225), alle Zustand `ready`, alle mit
  Abschluss > 30 Tage (spätester 15.11.2026 18:01); nicht erledigte unverändert (2 → 2); kein Medium berührt. In der
  Migrationsprobe (Sicherung 14.12.) waren es 19, weil v0.8.136 am 15.12. bereits einen Teil bereinigt hatte.
- Werkzeuge: Scratchpad `v0137/install-0137.ps1`, `v0137/nach-install-0137.cjs` (Log `nach-install-0137.log`).

### Regelverstoß
- Bei der Mobile-Prüfung einmal ein lesender GET `http://127.0.0.1:3001/api/health` gegen den Produktionsserver (Antwort 200).
  Die Ports 3001/3443 sind tabu — **Regelverstoß**, ohne Schreibwirkung. Owner 16.12.: künftig strikt einhalten; Server- und
  Mobile-Zustand nur aus Kopien der Datenbanken.

### Abschlusssicherung
- `2026-12-16_nach-v0.8.137` auf E: und F:, App geschlossen, 2764 Dateien, Manifeste gleich, beide Prüfungen ok. Die
  Server-WAL ist nach dem sauberen Beenden durch v0.8.137 eingearbeitet und entfernt (keine -wal/-shm mehr im Datenordner).

**V0137_CANONICALLY_CLOSED** (16.12.2026).

### Offen
- `image-store-migration` „A Mobile" einmal verzögert — weiterhin dokumentiert (`test-regression-2026-12-16.md`).
- `CLEAN_TEST_BASELINE_READY` nicht gesetzt; gültig ist `TARGETED_REGRESSION_GREEN`.
- PC2 auf 0.8.137 aktualisieren (vorher Ausgangskorb prüfen).
