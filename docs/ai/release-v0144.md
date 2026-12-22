# Release v0.8.144 (22.12.2026)

## Inhalt
- Approval-Sammelrechnung: Rechnungsdatum wählbar (Primary und PC2), „Correct sale date" für unbezahlte und teilbezahlte Sammelrechnungen
  (nur am Primary, nicht nach Endrechnung), Anzeige DD/MM/YYYY, feste Aktionsknöpfe (`d3731695`, `25bd0310`, `2006accb`). Vertrag: `docs/agent-i-collected-contract.md` 8a.
- `d6954715` klare Meldung, wenn Gebuchtes nicht gespeichert werden konnte; der Hinweis bleibt nach dem Schließen stehen.
- `9a109f98` gescheitertes COMMIT wird zurückgerollt, ungeklärter Zustand gesperrt. `04cf57b9` die Sperre hält auch vorgemerktes Speichern
  und vorbereitete Schreibbefehle an. Regel: `docs/ai/commit-rollback.md`.
- Kein neues Schema, keine Änderung an Druck, VAT, NBR. Etappe S und Performance sind NICHT enthalten (v0.8.145).

## Tests
- Basis: letzter Volllauf (`test-baseline-abschlussbericht-2026-12-15.md`) und die Nachweise v0.8.139–v0.8.143; seitdem gezielt (`TARGETED_REGRESSION_GREEN`).
- Node auf `04cf57b9`: 247/247 betroffene Suiten; davor auf dem Stand von `9a109f98` 278/279 — rot nur `partner-balance-text`
  (Klasse Testumgebung: Import ohne `.ts`, unverändert seit v0.8.143; gebündelt gestartet 4/0).
- `commit-rollback` 147/0 (ohne COMMIT-Fix 46 rot, ohne Sperr-Korrektur 10 rot), `combined-save-failure` 220/0. TS-Gate grün.
- E2E auf `b6c62d2e` (danach nur Release Notes geändert; Primary 9cc1b036…, Client 046fbc10…): combined-sale-date ABC 73/0, S 10/0, U 34/0,
  M mit PC2 aus v0.8.143-Quellstand 6/0; agent-i-collected 95/0; r5d-transfer-parity 108/0; invoice-payments-pc2 10/0; pc2-save-reliability 56/0;
  invoice-a5-print 48/0. Beleg vor und nach der Datumskorrektur byte-gleich mit dem bisherigen Druck.

## Release-Build (Staging `E:\software\lataif\release-staging\v0.8.144`)
- Build-Commit `36f4ea94`.
- Setup `LATAIF_0.8.144_x64-setup.exe` 18 284 639 Byte, SHA-256 `fa16e52af6d5b1e6a25916d98eec6258900585c15360ca71d6c834900f8c3ae8`;
  `.sig` `b591364f…`; `latest.json` `cf877e56…` (ohne BOM, Signatur = .sig).
- Updater-Signatur gültig (6C3EE2144C0C6F91), Gegenprobe abgelehnt; Setup- und Programmversion 0.8.144; `lataif.exe` `740df742…`;
  keine E2E-Werkzeuge; Frontend 311/311 eingebettet. Programm nicht gestartet.

## Veröffentlichung, Installation, Abschluss (22.12.) — KANONISCH ABGESCHLOSSEN
- Veröffentlicht: origin/main Fast-Forward da72a6ec → 70b41988; annotierter Tag `v0.8.144` → `36f4ea94`; GitHub Release öffentlich,
  Latest, 3 Assets; öffentliche Downloads byte-gleich Staging. Installer in `E:\LATAIF\Installer\v0.8.144` (SHA fa16e52a… gleich).
- Sicherung `2026-12-22_vor-v0.8.144` E:+F: ok (2860 Dateien, 2285 Medien, beide DB ok); Probe install-0144 -Probe grün.
- Installation Primary (`/S /UPDATE`, UAC durch Owner): ExitCode 0, 0.8.143 → 0.8.144, Registrierung „LATAIF 0.8.144" `E:\LATAIF\App`;
  Daten nach Installation byte-gleich Sicherung (lataif.db cc56eb22…, Server ea571945…). Installierte `lataif.exe` `8479109e…` weicht vom
  Build-Ordner nur in 3 Bytes ab (Tauri-Bundle-Typ `UNK` → `NSS`, beim Verpacken gesetzt).
- Erststart durch Owner ok; Nachprüfung `nach-install-0144.cjs` bei laufender App (nur lesend, Kopie): 33/1. Rot nur „keine fachliche Zeile
  geändert": automatischer Foto-Index EINES Artikels (nur `image_hash`, `image_description`, `image_embedding`), Code unverändert seit v0.8.143,
  erwartet. Im ersten Lauf 24 s nach dem Start stand derselbe Eintrag noch im Ausgangskorb, danach übertragen (Timing).
- Sicherung `2026-12-22_nach-v0.8.144` E:+F: ok (2860 Dateien, 2285 Medien, beide DB ok).
- Offen: PC2 auf 0.8.144 separat (vorher Ausgangskorb und offene Aufträge prüfen; PC2-Produktion nicht von hier verändert).
- Offen: COMMIT- und Sperr-Korrekturen in v0.8.145 übernehmen (`docs/ai/release-pruefung-vormerkungen.md`), erst nach dem Nachtlauf.
