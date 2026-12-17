# Release-Vorbereitung v0.8.138 (17.12.2026) — Partner-System, noch nicht freigegeben

Owner 17.12.: Partner-System einschließlich neuer Oberfläche akzeptiert; Release-Vorbereitung. Kein Versionssprung, kein Push,
kein Tag, kein Build für die Veröffentlichung, keine Installation — erst Abschlussbericht und Freigabe.

## Quelle

- Branch `fix/kleine-korrekturen-0136` (desktop-b1), Vorfahr Tag `v0.8.137` (`356143d1`); `main` vollständig enthalten.
- Produktänderungen seit v0.8.137 (nur `src/`; `src-tauri/`, `server/` unverändert):
  - Partner Etappe 1 `0b05d852` — Aufwands-Zusatzkosten (Reparatur als Aufwand, Additional Costs) nach Anteilen teilen (P6), Befund 2e.
  - Etappe 2 `ad6ad4ef` — Direktzahlung des Partners an den Lieferanten, Vorfinanzierung über den eigenen Anteil (P2).
  - Etappe 3 `2b5ca7d0` — Verkaufserlös ganz/teilweise durch den Partner erhalten.
  - Etappe 4 `2c8105d7` + `bc9d19b9` — Übernahme zum vereinbarten Preis (P5), durch LATAIF oder den Partner (Rechnung an den verknüpften Kunden).
  - Etappe 5 `053b114c` + `384ad90a` — Einkaufspreiskorrektur gemeinsamer Zeilen, auch bei Direktzahlung und nach Verkauf/Abrechnung.
  - Etappe 6 `1bca1138` — Partnerkonto mit getrennten Salden (Kapital / Artikel) und Gesamtsaldo.
  - P7 `312ead92` — Edit von Partner-Ein-/Auszahlungen.
  - Oberfläche `9d69eb77`, `52a3f2c4`, `71a068db`, `e9979089`, `d6aeb18e`, `96f61539` — Partnerübersicht (Kacheln, Filter,
    Suche, Sortierung nach Datum, Balken = Partneranteil, keine Lieferantenschulden; nur Anzeige). `6deaa5e1` durch `314875ab` zurückgenommen.
- Fachliche Grundlage: `docs/partner-system-review-1612.md` (§6 P1–P7, §7 Umsetzung), Abnahmematrix `docs/partner-preview-abnahme-1612.md`.

## Schema und Produktionsdaten

- Kein neues Schema: keine Tabelle, keine Spalte. `item_partner_movements.kind` kennt `TAKEOVER` bereits seit ≤ v0.8.137.
- Einzige Startmigration: Einstellung `partners.expense_cost_share_since` (Kategorie `system`) einmal je Datenbank auf den
  Erststart gesetzt, nie überschrieben. Ältere Aufwandskosten bleiben unverteilt (P1).
- P1-Altfälle der Produktion (Sicherung `2026-12-16_nach-v0.8.137`, nur gelesen): 3 gemeinsame Zeilen (PUR-34, PUR-37,
  PUR-66; je Dr Khalid 50 %), unverkauft, ohne Partnerbewegungen, ohne Zusatzkosten → keine Abrechnung betroffen.
- Hauptbuch: neue Buchungen nur über bestehende Konten (`PARTNER_ITEM_BALANCE`, `PARTNER_ITEM_PROFIT_SHARE`, `ACCOUNTS_PAYABLE`);
  `postPartnerDirectCost` verlangt genau eine Quelle (Ausgabe oder Einkauf). VAT, NBR-Export, Kartengebühren unverändert.
- PC2-Befehle: Primary nimmt zusätzliche Felder an (`beyondShare`, `invoiceId`, `replacesMovementId`, `agreedPrice`,
  `byPartnerId`, `date`); ein alter Client schickt nur die bisherigen — kompatibel. Primary zuerst aktualisieren.

### Migrationsprobe v0.8.137 → v0.8.138 — 41/2, beide erwartet

Isolierte Kopie `2026-12-16_nach-v0.8.137` (nur `lataif.db`, Hash = Manifest), E2E-Build `96f61539`, Erst- und Zweitstart
(Werkzeug Scratchpad `v0138/start-probe-0138.mjs`, Log `probe-0138.log`):
- P6-Stichtag einmal gesetzt, beim Zweitstart unverändert; Partnerbewegungen (0) und Anteile unverändert.
- Keine neue Tabelle/Spalte, keine fachliche Zeile geändert, Hauptbuch-Salden gleich, `final_issued_at` gleich,
  `sync_changelog`/`audit_log` byte-gleich, Quelle byte-gleich.
- Die 2 Abweichungen: C1 (seit v0.8.134) entfernt beim Start 1 erledigten Foto-Auftrag (> 30 Tage); dadurch melden
  „keine fachliche Zeile“ und „Ingest-Jobs unverändert“ je `media_ingest_jobs`. Kein Medium betroffen — wie bei v0.8.137 (36/2).

## Tests — `TARGETED_REGRESSION_GREEN` (Stand `96f61539` + Testpin)

Basis: Volllauf vom 16.12. (`docs/ai/test-regression-2026-12-16.md`, v0.8.137). Seitdem Buchhaltung geändert → umfangreiche
gezielte Regression aller berührten Pfade (Partner, Einkauf, Verrechnung, Zusatzkosten, Hauptbuch, PC2, Sync, Recovery, Mobile):
- Node: jede Suite, die ein geändertes Modul importiert (`item-participation*`, `partner-*`, `purchase-settled`,
  `purchase-edit-house`, `item-costs`, `ledger/posting`): **188 Suiten (190 Treffer − 2 Hilfsdateien in `test/v0125`), 15 452+ Prüfungen grün**.
  Einziger Fehler: `role-link/customer-supplier-role` 81/1 — **veralteter Testpin** (neuer erlaubter Leser
  `partner-takeover.ts`, liest wie `partner-offsets.ts` nur die ausdrückliche Partner→Kunde-Verknüpfung); ergänzt → 82/0.
  (`agent-share/i-collected` 201/0 und `sale-date` 66/0 einzeln nachgewiesen; zwei Hilfsdateien in `test/v0125` sind keine Suiten.)
- E2E (ein Build, Client + Primary): `partner-items-pc2` 29/0, `partner-settle-confirm` 37/0, `b23-purchase-offset` 160/0,
  `b1-offset` 43/0, `item-costs` (Primary + PC2) 14/0, `purchase-edit-pc2` 55/0, `purchase-edit-lines-pc2` 22/0.
- TS-Gate `tsconfig.app.json` grün. Rust unverändert → Rust-Ergebnisse vom 16.12. gültig.
- Übernommen ohne neuen Lauf (Code/Daten nicht berührt): alle übrigen E2E-Suiten des Volllaufs 16.12.

## Sicherung und Update (vorbereitet, nichts ausgeführt)

1. Owner: Primary und PC2 schließen; PC2 bleibt aus (Ausgangskorb vor dessen Update prüfen).
2. Vollsicherung `2026-12-xx_vor-v0.8.138` auf E: (`E:\LATAIF\Manual-Backups`) und F: (`F:\LATAIF-Backups`), Manifeste gleich,
   `integrity_check` auf Kopie.
3. Nach Freigabe: Versionssprung 0.8.138 + Release Notes, signierter Release-Build in `release-staging\v0.8.138`, Prüfung
   (Signatur, latest.json ohne BOM), Veröffentlichung.
4. Installation `v0138/install-0138.ps1 -Sicherung … -SetupSha …` (erst mit `-Probe`); Server-WAL/SHM nur verlangt, wenn sie
   in der Sicherung stehen. App nicht starten — Erststart durch den Owner.
5. Nachprüfung lesend auf Kopie (Vorlage `nach-install-0137.cjs`, zusätzlich P6-Stichtag), Sicherung `nach-v0.8.138` E:+F:.

## Offene Risiken

- P6-Stichtag = Erststart: Aufwandskosten vor dem Erststart werden nicht geteilt (gewollt, P1); Produktion hat keine betroffenen Fälle.
- PC2 läuft noch alte Version; Partner-Neuerungen am PC2 erst nach dessen Update (Primary-Befehle abwärtskompatibel).
- `image-store-migration` „A Mobile" (einmal verzögert, v0.8.137) weiter dokumentiert; Handy-Eingang nicht berührt.
- `CLEAN_TEST_BASELINE_READY` nicht gesetzt; gültig ist `TARGETED_REGRESSION_GREEN`.

## Klärungen vor dem Build (Owner 17.12.)

- Node-Zählung: 190 Treffer der Modulsuche, davon 2 Hilfsdateien in `test/v0125` (keine Suiten) → **188 Suiten**, alle grün.
- Migrationsprobe: beide Abweichungen betreffen nur `media_ingest_jobs`, genau 1 Zeile entfernt
  (`job-photo-repair-gallery-…`, Zustand `ready`, abgeschlossen 16.11.2026 > 30 Tage → C1). Medientabellen gleich
  (Links 853, Objekte 846, Varianten 846, Blobs 1686, Generationen 2555).
- PC2-Abwärtskompatibilität (Werkzeug `v0138/pc2-compat.cjs`): alle 6 Partner-Operationen von v0.8.101 und v0.8.137 im neuen
  Stand gleich benannt, alte Felder jeweils Teilmenge der neuen; ohne neue Felder nimmt der Primary den bisherigen Weg
  (`takeOverInHouse`, `recordItemMovementInHouse`). Gespiegelte Partnerzeilen: `TAKEOVER` im Schema seit v0.8.61, `method` frei.

## Release-Build (Staging `E:\software\lataif\release-staging\v0.8.138`)

- Build-Commit `8a14c8be` „v0.8.138: Version + Release Notes" (package.json/-lock, tauri.conf.json, Cargo.toml/.lock,
  `RELEASE_NOTES_v0.8.138.md`).
- Setup `LATAIF_0.8.138_x64-setup.exe` 18 273 884 Byte, SHA-256 `bef37f777b7c7bac83850fb06070f3cafa99981deb302c7eb43c65d493066cf1`;
  `.sig` `4f9306dc…`; `latest.json` `57c57c0d…` (ohne BOM, Signatur = .sig, URL → v0.8.138); `SHA256SUMS.txt`, `BUILD-INFO.txt`.
- Updater-Signatur gültig (Schlüssel 6C3EE2144C0C6F91), Gegenprobe abgelehnt; Setup- und Programmversion 0.8.138.
- `lataif.exe` SHA-256 `172ece3c…`; keine E2E-Werkzeuge; Frontend 310/310 eingebettet, dist direkt davor gebaut.
- Programm nicht gestartet. Nicht veröffentlicht, kein Push, kein Tag, nicht installiert.

**V0138_RELEASE_READY** (17.12.2026) — wartet auf Owner-Freigabe für Push/Veröffentlichung/Installation.

## Produktionsabschluss v0.8.138 (17.12.2026)

### Veröffentlichung (Owner-Freigabe 17.12.)
- origin/main Fast-Forward `9faefb14` → `464b9231`; annotierter Tag `v0.8.138` → Build-Commit `8a14c8be`.
- GitHub Release „LATAIF v0.8.138" Public Latest (kein Entwurf) mit Setup, `.sig`, `latest.json` aus dem Staging, unverändert.
- Öffentlicher Download, `.sig` und `releases/latest/download/latest.json` byte-gleich mit dem Staging; Setup SHA-256
  `bef37f77…`; latest.json Version 0.8.138, URL → v0.8.138, Signatur = .sig; `releases/latest` → v0.8.138.

### Sicherung vor der Installation
- `2026-12-17_vor-v0.8.138` auf E: und F:, App geschlossen, keine WAL/SHM im Datenordner, 2773 Dateien, Manifeste gleich,
  beide unabhängig geprüft (`pruefen`: alle Dateien, integrity_check beider Datenbanken ok).
- Installations-Probe (`install-0138.ps1 -Probe`) bestanden.

### Installation (Primary, Owner-Freigabe „Installieren")
- `/S /UPDATE` aus `E:\LATAIF\Installer\v0.8.138` (= öffentlicher Download), ExitCode 0; Version 0.8.138, Registrierung
  „LATAIF 0.8.138" `E:\LATAIF\App`; beide Datenbanken danach byte-gleich mit der Sicherung. App nicht gestartet.
- Installierte `lataif.exe` SHA-256 `8653f86b…` (Build `172ece3c…` + Bundle-Typ-Marke, wie bei v0.8.137).
- Erststart durch den Owner (17.12., 15:03).

### Nachprüfung nach Erststart (nur lesend, stabile Kopie, App geschlossen): 29/2, beide erklärt
- Datenbanken heil; kein neues Schema; keine fachliche Zeile geändert; Hauptbuch: Salden unverändert, ausgeglichen;
  Medien 2198 Dateien gleich, keine Migration/Löschung; Recovery-Spiegel wie Sicherung (16 Tabellen, 91 Zeilen).
- **P6-Stichtag** einmal gesetzt (`2026-12-17T12:03:13Z`, `system`); Partnerbewegungen und 6 Anteile wie Sicherung.
- C1: 0 Foto-Aufträge bereinigt (keiner älter als 30 Tage), nicht erledigte unverändert (2 → 2).
- ✗ 1 „laufende App hält LATAIF-AKTIV.lock": erwartet, die Prüfung lief bei **geschlossener** App.
- ✗ 2 „keine historische Bereinigung": 14 Changelog-Zeilen nur Feld `synced` 0 → 1 und 14 neue Server-Changelog-Zeilen —
  die 14 Änderungen des Owners vom 17.12. vormittags (Artikel 2, Rechnungen 2, Rechnungszeile 1, Zahlung 1, Kunde 1,
  Hauptbuch 7) standen beim Schließen noch im Ausgangskorb und wurden beim Erststart normal hochgeladen. Kein Inhalt
  geändert, keine Zeile weg; Ausgangskorb danach leer (0 unsynced).
- Werkzeug: Scratchpad `v0138/nach-install-0138.cjs` (Log `nach-install-0138.log`).

### Abschlusssicherung
- `2026-12-17_nach-v0.8.138` auf E: und F:, App geschlossen, 2773 Dateien, beide Ziele geprüft ok.

**V0138_CANONICALLY_CLOSED** (17.12.2026).

### Offen
- PC2 auf 0.8.138 aktualisieren (vorher Ausgangskorb prüfen); bis dahin arbeitet er abwärtskompatibel mit dem Primary.
- `image-store-migration` „A Mobile" weiterhin dokumentiert; `CLEAN_TEST_BASELINE_READY` nicht gesetzt.
