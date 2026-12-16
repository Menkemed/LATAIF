# Gezielte Regression 16.12.2026 — F-SYNC-REV

Ergebnis: **TARGETED_REGRESSION_GREEN** (Teststandard, Abschnitt „Zwei Nachweise, zwei Marker").
**Nicht** `CLEAN_TEST_BASELINE_READY`: die Suiten liefen auf zwei Ständen (siehe unten), nicht in einem einzigen Volllauf.

## Basis und Änderungen

- Basislauf: Volllauf auf `2e6b565e` (15./16.12., Bericht `test-baseline-abschlussbericht-2026-12-15.md`).
- Seitdem:
  - `a0eaeb25` fix(sync) F-SYNC-REV — einziger Produktcode (`own-echo.ts`, `sync-service.ts`) + Unit-Test.
  - `305e1be9`, `fb31deca`, `831a5f0f`, `1fcf6693` — nur Tests (Race-Fixes r5e und r7b-pp12-shutdown, Diagnosen).
  - `d9dfe7a2` — Teststandard (Doku).
- Test-Apps neu gebaut nach `a0eaeb25`; danach kein Produktcode mehr geändert.

## Produktfehler F-SYNC-REV

- Positions-/Zahlungs-Trigger erhöhen die Fassung des Kopfes (orders, repairs, invoices, offers, sales_returns,
  agent_transfers) ohne eigenen Changelog-Eintrag. Ein älteres eigenes Echo galt als `own-current` und setzte
  `revision` zurück (belegt: 24 → 21). Folge: gültige PC2-Kostenkorrektur „Claim back" als RECORD_CHANGED abgewiesen;
  eine Fassung hätte doppelt vergeben und der Schutz vor veralteten Änderungen geschwächt werden können.
- Fix: belegt eigenes Echo wird wie bisher angewendet, die höhere lokale Fassung bleibt (`keepRevisionForOwnEcho`,
  nur lesend vor `decideOwnEcho`, Wiederherstellung nach `applySyncChange`, in derselben Anwende-Transaktion).
  Fremde Einträge, Löschungen, Cursor, I1/I2, Gruppen und Konfliktbehandlung unverändert; generisch für jede Tabelle
  mit `id` + `revision`.
- **v0.8.136 (installiert) enthält denselben Fehler**: `git diff v0.8.136 a0eaeb25~1 -- src/core/sync/own-echo.ts
  src/core/sync/sync-service.ts src/core/db/database.ts` ist leer. Reproduktion nur isoliert (E2E), keine Produktion.

Verbindliche Regressionstests:

| # | Anforderung | Nachweis |
|---|---|---|
| 1 | Revision 24 nicht durch eigenes Echo 21 zurückgesetzt | `f-sync-rev-own-echo` 9/0 (Negativkontrolle alter Code: 4 rot) |
| 2 | Veraltete PC2-Änderungen bleiben gesperrt | Unit-Test (veraltete 21 passt nicht mehr); E2E-Suiten mit Sperre grün |
| 3 | Gültige PC2-Kostenkorrektur mit Claim back gespeichert | `custom-order-pc2` 3/3 grün (vorher 6/7 rot) |
| 4 | Lieferantenrückforderung + Hauptbuch genau einmal | `custom-order-pc2` (Rückforderung, genau 1 Ausgabe-Zahlung, Buchungen) |
| 5 | Gültige fremde Änderungen weiter verarbeitet | Unit-Test (fremd höher → 30); alle PC2-Suiten grün |
| 6 | Wiederholte Echos und Neustarts sicher | Unit-Test (Echo doppelt, Neustart per Export); `self-echo-b21a`, `sync-cursor-durability` grün |

## Gelaufene Tests

| Teil | Stand | Ergebnis |
|---|---|---|
| 111 E2E (80 PC2 + 31 Primary/Mobile/Sync/Recovery/Daten) | `d9dfe7a2` | 110 grün, 1 Treiberabsturz (r7b-pp12-shutdown) |
| old-version-release | `d9dfe7a2` | grün |
| image-store-migration | `d9dfe7a2` | 83/4 rot (s. offene Beobachtung) |
| Rust `cargo test` | `d9dfe7a2` | 1146/0, 4 ignoriert |
| Rust-Lasttest `a_crowded_machine` (ignoriert) | `d9dfe7a2` | grün (Ausführung unter C:, s. unten) |
| Node `npm test` | `d9dfe7a2` | 403/403 |
| r7b-pp12-shutdown allein | `1fcf6693` | grün |
| image-store-migration allein | `1fcf6693` | 87/0 |
| übrige 34 E2E | `1fcf6693` | 34/0 |

`d9dfe7a2` → `1fcf6693`: nur eine Diagnosezeile in `image-store-migration.e2e.mjs`. Damit sind alle 147 Suiten
nach dem Fix grün; die 34 „übernehmbaren" wurden doch ausgeführt, weil die Abhängigkeitsprüfung nicht hält: auch der
Primary allein holt seine eigenen Änderungen vom eigenen Server zurück und durchläuft damit den geänderten Code.

## Einordnungen

- **Treiberabsturz `0xC0000409`** (pc2-reliability, r4c3 am 16.12. früh; r7b-pp12-shutdown heute): bekannter Abbruch
  von node.exe selbst (seit 04.11., `scripts/e2e-diag-runner.mjs`, `acceptance-rules.md`). Über die Bereinigung 8× in
  8 verschiedenen Suiten, 9–133 s nach Start, ohne Ausgabe, ohne Windows-Ereignis/WER-Bericht. Alle vier Kriterien der
  Abnahmeregel erfüllt (Exit-Code, kein eigener Fehlschlag, Reste abgeräumt, Wiederholung grün). Kein Produktfehler.
- **Rust-Lasttest `a_crowded_machine`**: derselbe Code (HEAD) ist unter `%TEMP%` (Laufwerk C:) 2/2 grün und im
  Arbeitsordner auf E: 2/2 rot; der Septemberstand `c27f0453` unter C: 3/3 grün, binäre Suche über 242 Commits ohne
  roten Stand. → abhängig vom Ausführungsort (Dateisperre durch Echtzeitschutz auf E:), kein Codefehler. Medienintegrität:
  der Fehler wird gemeldet, die Temp-Datei entfernt, das vorherige Journal bleibt intakt; kein stiller Verlust.
- **r5e-order-purchase-parity, r7b-pp12-shutdown (rot)**: Test-Races, behoben (`305e1be9`, `fb31deca`).
- **filialansicht-final, invoice-vat-ui (rot im Basislauf)**: die Produktions-App lief; Isolationsprüfung misst die
  Produktions-DB. Jetzt bei geschlossener App grün.

## Offene Beobachtung (kein Befund am geänderten Code)

- `image-store-migration` „A Mobile: am Primary übernommen" einmal nicht rechtzeitig (80 s), 3 Folgeprüfungen rot; die
  Wiederholung 87/0. Der Handy-Eingang (`mobile-upload-drain.ts`) nutzt weder `own-echo` noch `sync-service`. Die Ursache
  der einmaligen Verzögerung ist **nicht belegt**; ab `1fcf6693` gibt die Suite beim Fehlschlag den Stand des
  Handy-Eingangs aus. Bei erneutem Auftreten mit dieser Diagnose einordnen.
