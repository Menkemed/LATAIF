# Testgrundlinie — Bericht zum Abschlusslauf (15.12.2026)

Stand: `2e6b565e`, Branch `fix/kleine-korrekturen-0136` (desktop-b1). Alles lokal, kein Push, kein Release-Build.
**Die Marke `CLEAN_TEST_BASELINE_READY` ist NICHT gesetzt:** 3 Befunde sind noch offen.

## Ergebnis Abschlusslauf (ein Git-Stand, vor- und nachher `2e6b565e`)

| Teil | Ergebnis |
|---|---|
| E2E 147 Suiten | 140 grün, 5 rot, 2 Treiberabstürze (0xC0000409 nach 14–16 s) |
| image-store-migration (eigene Quelle, 180 min) | grün 87/0 |
| old-version-release (snap-2026-11-17) | grün |
| cargo test (target-test) | 1146 / 0 / 4 ignoriert |
| Lasttest `a_crowded_machine…` (`--ignored`) | **rot** |
| Node-Sweep | 402/402 |

## Einzelne Wiederholung der Abweichler (derselbe Stand, Produktions-App geschlossen)

| Suite | Abschlusslauf | Wiederholung | Einordnung |
|---|---|---|---|
| filialansicht-final | rot | grün | Umgebung: die echte LATAIF-App lief während des Laufs (PID 18944, letzte Schreibzeit der Produktions-DB 19:45); Isolationsprüfung „Produktion unberührt“ prüft die Änderungszeit |
| invoice-vat-ui | rot | grün | dasselbe (ISOLATION Produktions-DB Änderungszeit); alle VAT-Prüfungen grün |
| pc2-reliability | Absturz | grün | Absturz des Testtreibers unter Last, nicht reproduziert |
| r4c3-lifecycle-writes | Absturz | grün | dasselbe |
| r7b-pp12-shutdown | rot | grün | Schließen während Abgleich unter Last, nicht reproduziert |
| **custom-order-pc2** | rot | **rot** | offen: Kostenkorrektur PC2 „bezahlt 4 → 3, Claim back“ — keine Rückforderung gebucht (Klicks OK) |
| **r5e-order-purchase-parity** | rot | **rot** | offen: EDIT-PARITÄT, Bearbeitungsmaske am Primary schließt nicht, Felder „Supplier name/price“ ohne Beschriftung gefunden |
| **Lasttest Bildaufnahme** | rot | **rot** | offen: `prepare` scheitert sporadisch mit `PermissionDenied (os 5)` unter 4 parallelen Threads |

Beide E2E-Suiten waren im Nachtlauf (alter Debug-Build) grün. Seitdem geändert: nur Tests und `9ae571dd` (Fremdbibliotheken im
Debug-Profil optimiert). Ob der neue Build (Zeitverhalten) oder etwas anderes die Ursache ist, ist noch nicht belegt.
Der Lasttest lief in dieser Grundlinie zum ersten Mal; ob er mit dem alten Profil grün war, ist nicht belegt.

## Die 8 Restbefunde (alle geklärt)

Siehe `docs/ai/test-baseline-2026-12-15.md`, Abschnitt „Abschluss 16.12.“: alles Test-, Harness- oder Umgebungsfehler,
Commits `2684a785`, `30618f7a`, `f0d71193`, `529f542b`, `337c919d`, `9e8f13f2`, `bc4ff760`, `9ae571dd`, `64810d15`, Doku `2e6b565e`.

## Produktfehler insgesamt

2, beide behoben: `48922d92` (Kommission laden), `032af18a` (Inventur-Ergebnisse sichtbar).

## Nächste Schritte

1. custom-order-pc2 und r5e einzeln mit Diagnose untersuchen (Build-Profil als Ursache ein-/ausschließen).
2. Lasttest mit altem und neuem Profil vergleichen (`PermissionDenied` = Windows-Dateisperre).
3. Danach erneuter vollständiger Lauf auf einem Stand; Produktions-App währenddessen geschlossen lassen.
