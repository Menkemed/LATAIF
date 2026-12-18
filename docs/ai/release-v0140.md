# Release v0.8.140 (18.12.2026)

## Inhalt
- Einzige Änderung gegenüber v0.8.139: `4636d93f` — Partnerseite, Balken-Bezeichnungen „Paid to LATAIF" / „Paid to supplier" /
  „Still open" (vorher „To LATAIF" / „To supplier (direct)" / „Remaining"), unter jedem Balken und in der Legende.
  Nur Anzeigetext in `src/components/partners/PartnerItemOverview.tsx`; Farben, Beträge, Logik, Buchhaltung unverändert.
- Kein neues Schema, keine neue Tabelle/Spalte.

## Tests (Owner: Nachweise übernehmen, kein Volllauf)
- Übernommen aus v0.8.139 (`docs/ai/release-v0139.md`): alle Nachweise unberührt, da nur 4 Zeichenketten einer Anzeige-Komponente.
- Zusätzlich zu 4636d93f: TS-Gate `tsconfig.app.json` grün; alle 23 `test/partner-items/*.test.ts` grün; kein Test pinnte die alten Texte;
  Preview Partnerseite zeigt nur „Paid to LATAIF", „Paid to supplier", „Still open", „Credit".

## Release-Build (Staging `E:\software\lataif\release-staging\v0.8.140`)
- Build-Commit `a241fffb` „v0.8.140: Version + Release Notes" (package.json/-lock, tauri.conf.json, Cargo.toml/.lock, `RELEASE_NOTES_v0.8.140.md`).
- Setup `LATAIF_0.8.140_x64-setup.exe` 18 283 941 Byte, SHA-256 `06d34a27fc8a76f17e8270afa5b59aee87cb62d0b8d55d54714d848da46f15cf`;
  `.sig` `bbf1ea38…`; `latest.json` `ea012f82…` (ohne BOM, Signatur = .sig).
- Updater-Signatur gültig (6C3EE2144C0C6F91), Gegenprobe abgelehnt; Setup- und Programmversion 0.8.140; `lataif.exe` `40492709…`;
  keine E2E-Werkzeuge; Frontend 311/311 eingebettet. Programm nicht gestartet.
