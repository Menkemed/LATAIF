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
