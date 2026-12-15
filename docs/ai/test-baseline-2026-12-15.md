# Testgrundlinie 15.12.2026 — Befunde, Klasse, Nachweis

Branch `fix/kleine-korrekturen-0136` (desktop-b1), lokal, kein Push, kein Release. Maßstab: `docs/ai/test-standard.md`.
Rust `cargo test` 1146/0 (4 ignoriert), Node-Sweep 402/402. Erster E2E-Vollauf: 118 grün, 26 rot, 3 Treiberabstürze
(einzeln wiederholt grün). Danach Runden w1–w5 nur über die roten Suiten. Ergebnis des Nachtlaufs:
`%TEMP%\claude\s\563476165657\scratchpad\base\nacht\summary.txt`.

## Produktfehler (behoben)

| Befund | Ursache | Fix | Nachweis |
|---|---|---|---|
| consignment-payout-edit | Detailseite zeigte vor dem ersten Laden „nicht gefunden“ | `48922d92` (Store startet mit `loading: true`) | grün w3 |
| inventory-modal §G3.14 | Speichern schickte ausgeblendete, schon entschiedene Karten mit → „not in this inventory“ | `032af18a` (nur sichtbare Urteile) | grün w5 |

## Veraltete Tests (Regel geändert, Test angepasst)

| Suite | Geltende Regel | Commit |
|---|---|---|
| c6-release-hardening | Client-Modus ohne `[data-client-mode]` | `fabda7e2` |
| collections-card-cache | Primary zeigt die neue Vorschau sofort | `28e7cd63` |
| pp14 | E1-Stichtag eigene Reparaturkosten | `45b5c3ce` |
| repair-hover-card, repair-vat-photo | Foto über den Zuschnitt-Dialog (v0.8.129) | `524f253e` |
| superseded-edit-plans P7 | Zurückspielen lässt Sperrdateien liegen (v0.8.119) | `1424f160` |
| desktop-contract | Gold-Schmuck ohne Marken-/Namensfeld (`ca8ba70d`) | `696cf54e` |
| invoice-payments-pc2 | Change method braucht Hauptbuchzeilen; nichts vor dem Buchungsstichtag | `bb12a519` |
| stock-lot-ui 2f/2g | App-Dialog statt `confirm`; verkaufter Transfer wird storniert (`eac78164`) | Commit „stock-lot-ui und VAT-Suiten“ |
| stock-lot-ui 0 | Start-Einordnung steht erst nach dem ersten fachlichen Speichern auf der Platte (`initDatabase` schreibt nur bei Schemaänderung; idempotent) | ebenda |
| release-safety-ui, vat-overview-ui | Buchungsstichtag (Standard 2026-10-15) sperrt Q2/Q3-Rückdatierung — belegt: „before the opening cut-off (2026-10-15)“; Testdatenbank jetzt 2026-01-01 | ebenda |
| repair-create-inhouse | Werkstattgebühr/Zusatzkosten sind `repair_lines` | Commit „Reparatur- und r7b-Fotosuiten“ |
| r7b-pp12-shutdown/-images/-mobile-takeover | Medienkern (MEDIA-REPAIR 20.09.), Handy über Ablage + `/api/command`, alter Push 403 | ebenda (noch nicht grün) |

## Testumgebung / Harness

- release-0134-migration: Testquelle ohne `sync_install_id.key`/`sync_jwt_secret.key` → Zustellung blieb aus. Quelle ergänzt; grün w5.
- storage-maintenance, mobile-price-lock, pre-destructive-and-d1: Anmeldemaske blitzt nach Neustart kurz auf (`c76ea10b`).
- r4c: eingeklappte Navigationsgruppe (`6412d2b9`). r5e: einmaliger ABBRUCH, nicht reproduziert (`b86bf4d9`).
- e2e-diag-runner: Zeitgrenze wurde nie erkannt, Test-Apps blieben stehen und sperrten den Build (`751f2880`).

## Offen (Ursache nicht abschließend belegt)

- **image-store-migration** (Testquelle `2026-11-16_vor-galerie-wartung`, Limit 180 min): `products.create` über PC2 braucht am
  Primary ~40 s (Brücke 20 s → `BRIDGE_TIMEOUT`, Artikel kommt danach genau einmal an); der Probelauf über 869 Pläne liefert
  in 45 min kein Ergebnis. Zuletzt grün bei v0.8.106 (ca9627d7). Debug-Build + 100-MB-Datenbank vor A2; Ursache der
  Verlangsamung offen (Performance). Kein Geld/Lager/VAT; die Bildmigration ist in Produktion abgeschlossen (17.11.).
- **runtime-scope-provisioning**: „Operation failed.“ nach korrekter Owner-Anmeldung; Rohmeldung wird jetzt ausgegeben.
- **r7b-pp12-images / -mobile-takeover / -shutdown**: auf das Medienmodell umgestellt; Restbefunde (Byte-Gleichheit der
  PC2-Fotos, Handyfotos in `media_links` nach 195 s nicht gefunden, 518-MB-Schließen während Abgleich) im Nachtlauf belegen.

## Nachtlauf 15./16.12.

E2E 134 grün / 8 rot / 0 Treiberabstürze; cargo test 1146/0 (4 ignoriert, eigener Zielordner target-test); Node-Sweep 402/402.
Danach vat-overview-ui grün (w6): der Test setzte „heute = Q3“ voraus (geschrieben 26.09.); jetzt Quartal des Laufdatums.

Rot und offen:
- release-safety-ui VAT1–VAT3: veraltet — seit v0.8.108 hält die Endrechnung ihr Datum bei der ersten Vollzahlung fest
  (finalization-date.ts); das spätere Verschieben der Zahlung auf Mai ändert das VAT-Quartal nicht mehr. Umbau nötig über
  „Correct final invoice date“ (ADMIN). Kein Produktfehler belegt.
- filialansicht-final (Direktstart: `invoke` undefiniert) und runtime-scope-provisioning (Rohmeldung „-“): beide ohne
  Tauri-Brücke im Fenster? Ursache offen.
- old-version-release: lief mit IM_SNAP snap-2026-11-10; dokumentierte Quelle ist snap-2026-11-17 (Umgebung, nicht nachgeprüft).
- r6d-finance-gold TEMPLATE-EDIT [PC2]: Rumpf-Pin, Ursache offen.
- r7b-pp12-images, r7b-pp12-mobile-takeover; image-store-migration (s. o.).

Marker `CLEAN_TEST_BASELINE_READY` erst bei 0 rot und 0 ungeklärt — Stand 15.12. noch nicht erreicht.
