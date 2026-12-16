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

## Abschluss 16.12. — die 8 Restbefunde (Einzelläufe)

Alle acht Befunde sind Test- oder Umgebungsfehler, kein Produktfehler. Der Programmcode hat sich nicht geändert (letzte
Produktänderung `032af18a`). Einzige Build-Änderung: `9ae571dd` (nur das Debug-Profil).

| Suite | Klasse | Ursache / Nachweis | Commit | Einzellauf |
|---|---|---|---|---|
| filialansicht-final | Harness | CDP hing am Fenster, bevor `__TAURI_INTERNALS__` geladen war → `invoke` undefiniert; jetzt Warten auf die Brücke | `2684a785` | grün |
| runtime-scope-provisioning | Harness | Pfad der App fest auf den Original-Worktree `desktop` (alte exe, 20 statt 22 Server-Migrationen → `HistoryDiverged` → „Operation failed.“); jetzt die eigene exe | `30618f7a` | 20/0 |
| r6d-finance-gold | Test datumsabhängig | Vorlage wird mit dem heutigen Tag angelegt; am 15. änderte die Bearbeitung „auf den 15.“ nichts, PC2 schickte zu Recht keinen Tag mit | `f0d71193` | 645/0 |
| release-safety-ui | veraltet (v0.8.108 + Stichtag v0.8.109) | Quartal folgt dem festgehaltenen Endrechnungsdatum; Umbau auf „Correct final invoice date“ (ADMIN) | `529f542b` | 21/0 |
| r7b-pp12-images | Test veraltet | Repair = Klasse main60, Lieferanten-Ausweis = standard: der Primary normalisiert selbst (Owner 14.11.), Bytes ≠ PC2-Bytes; Prüfung auf Vertrag statt Byte-Gleichheit, Behalten-Fälle weiter Byte für Byte | `337c919d` | 22/0 |
| r7b-pp12-mobile-takeover | Testfehler (meine Umstellung) | Abfrage-Parameter Typ/Rolle/Kennung statt Typ/Kennung/Rolle → nie Treffer; Daten waren vollständig gespeichert (Medienkette geprüft) | `9e8f13f2` | 20/0 |
| old-version-release | Umgebung | lief im Nachtlauf mit snap-2026-11-10; mit der dokumentierten Quelle snap-2026-11-17 | — | grün |
| image-store-migration | Umgebung + veraltet | s. u. | `bc4ff760`, `9ae571dd`, `64810d15` | 87/0 |

**image-store-migration im Einzelnen**
- BRIDGE_TIMEOUT: Der Debug-Build normalisierte Fotos 20–30× langsamer als Release (`bench_normalize_times`, 3000×2000:
  Debug 9,96 + 5,1 s, Release 0,54 + 0,16 s). `products.create` über PC2 brauchte am Primary ~40 s > Brücke 20 s.
- Tatsächliche Speicherung und Wiederholungsrisiko: Der Artikel kam bei jedem Timeout **genau einmal** an. Der Test prüft
  jetzt zusätzlich den Vertrag bei offener Antwort: `/api/command/status` = `completed`, Wiederholung mit derselben
  Kennung → derselbe Artikel, genau einer (alle 3 Kategorien grün). Die strenge 200-Prüfung bleibt unverändert.
- Abhilfe ohne Timeout-Erhöhung: `[profile.dev.package."*"] opt-level = 2` (nur Fremdbibliotheken, eigener Code weiter
  unoptimiert mit Debug-Prüfungen, Release-Profil unverändert). Neu gemessen: 3000×2000 2,35 + 0,50 s; PC2-Anlage 200 in
  < 20 s; Probelauf 869 Pläne in ~15 min statt ~62 min (Fortschritt alle 5 min protokolliert, gleichmäßig, kein Hänger).
- L2 „Datenordner exakt“: einzige Abweichung `LATAIF-AKTIV.lock`. Seit v0.8.119 (`4564fd2e`) hält die App diese Sperre;
  `manuelle-sicherung.mjs` sichert Steuerdateien bewusst nicht und lässt sie beim Zurückspielen liegen. Der Vergleich
  folgt jetzt derselben Regel; neu geprüft: die Vollsicherung enthält keine Steuerdatei.
- Abweichung gegenüber v0.8.106: die Sperrdatei gab es damals nicht (L2). Für die Laufzeit fand sich seit `ca9627d7` keine
  Änderung an Bildpipeline oder Brücke; der Grund für die damals kürzere Laufzeit im Debug-Build ist nicht belegt. Er ist durch
  das Debug-Profil gegenstandslos: die Prüfungen sind unverändert streng und grün.
- Nachgewiesen (87/0): 869/869 umgestellt, Probelauf = Ergebnis (0 abweichend), Vergleichsskript ok, Bildgrößen je Klasse,
  App- und Vollsicherungs-Rückweg, Zuordnungen und Karten wie vorher.

## 147 vs. 142 E2E-Suiten

`find test -name "*.e2e.mjs"` = 147. Der Nachtlauf nahm nur `test/e2e/*` (143) minus image-store (separat) = 142.
Nicht erfasst waren vier Suiten außerhalb von `test/e2e`: `test/e2e-safety/data-root-isolation`,
`test/mobile-purchase/mobile-purchase-page`, `test/preg5/mobile-consignment-page`, `test/preg5/mobile-repair-page`.
Im ersten Vollauf (Liste `e2e-liste.txt`) waren alle 147 enthalten, die vier waren grün. Der Abschlusslauf nimmt alle 147.

## Ignorierte Rust-Tests (4)

| Test | Grund |
|---|---|
| `instance_lock.rs:275` | Kindprozess-Hilfe der prozessübergreifenden Sperrtests; wird von diesen gestartet, nie allein |
| `media/ingest_tests.rs:514` `a_crowded_machine_never_loses_a_prepare_to_a_borrowed_file` | Lasttest, ~2 min; laut Doku bei Änderungen an den Publish-Primitiven mit `--ignored` laufen lassen — im Abschlusslauf einmal ausgeführt |
| `media/record_image.rs:208` `bench_normalize_times` | Messung ohne Assertions (Zeiten Debug/Release) |
| `media/record_image.rs:236` `bench_capture_profile` | Messung ohne Assertions |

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

## Nachtrag 16.12. — gezielte Regression

F-SYNC-REV (Produktfehler, auch in v0.8.136) behoben in `a0eaeb25`; Einordnung aller offenen Punkte und Ergebnis
`TARGETED_REGRESSION_GREEN` in `docs/ai/test-regression-2026-12-16.md`.
