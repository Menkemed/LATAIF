# Additional Costs & Item History (Owner-Freigabe 11.12.2026)

Stand: Branch `feature/item-costs` (Basis `origin/main` 6366ddf3 = v0.8.133), lokal, nicht released.
Der alte Branch `feature/customer-account` (594e1df2 + c33769fe) wurde **nicht** gemerged; übernommen wurden nur die
Kategorien (SHIPPING / REPAIR / POLISHING / SPARE_PARTS / OTHER) und die Belegverknüpfung als Idee.

## Vertrag (E1–E5)

| Punkt | Regel |
|---|---|
| Buchung | Jede Zusatzkost ist **ausschließlich eine Ausgabe** (`expenses`, Soll Betriebsaufwand / Haben A/P bzw. Kasse). Einkaufspreis, Lagerwert, Los-Einstand bleiben unverändert. |
| Margen-VAT | rechnet weiter nur mit dem ursprünglichen Einkaufspreis (`purchase_price_snapshot`); Zusatzkosten mindern den tatsächlichen Gewinn, nicht die Marge. |
| Verkauf | erlaubt auch an teil- oder voll verkauften Artikeln; keine PARTLY_SOLD-Sperre, keine Verteilung auf den Bestand. |
| Kategorien → Ausgabe | SHIPPING → `Transport`; REPAIR / POLISHING / SPARE_PARTS → `RepairCosts`; OTHER → `Miscellaneous`; Bezug `related_module = 'item_cost'`. |
| Mehrere Artikel | EINE Ausgabe, Zuordnung gleichmäßig (Fils, Rest auf dem letzten) oder manuell (Summe = Ausgabebetrag, sonst `ITEM_COST_SHARES_SUM`). Gebucht genau einmal. |
| Verknüpfen | bestehende Ausgabe zuordnen: keine zweite Buchung. Abgelehnt: Reparatur-Ausgaben (`ITEM_COST_EXPENSE_REPAIR`, stehen über die Reparatur in der Historie), anders gebundene Ausgaben, Kategorien Inventory / RepairServiceCost / Salary / CardFees, schon zugeordnete Ausgaben. |
| Arbeit ohne Kosten | Eintrag `origin = NOTE`, Betrag 0, keine Ausgabe, keine Buchung. |
| Ändern | Beschreibung, Kategorie, Lieferant, Datum (nur ohne Kosten), Aufteilung (Summe bleibt). Betrag/Datum einer Kost = die der Ausgabe (in Expenses ändern). |
| Ausgabe ändern | Betrag in Expenses → Zuordnungen folgen anteilig (`followExpenseAmount`, Fils, Rest auf dem letzten). |
| Entfernen | selbst angelegte Ausgabe: unbezahlt → storniert + gegengebucht (für alle Artikel der Ausgabe); bezahlt → `ITEM_COST_PAID`, nichts geändert. Verknüpfung: nur die Zuordnung endet, die Ausgabe bleibt. Ausgabe in Expenses gelöscht → Zuordnungen enden mit Grund (`releaseItemCostsOfExpense`). |
| Protokoll | jede Anlage/Änderung/Entfernung im `audit_log` (`entity_type = 'item_cost'`), Fassung (`revision`, `STALE_REVISION`), `action_id`-Replay (`ACTION_ID_REUSED`). |
| Rechte | ADMIN und MANAGER (Hausfolge `assertRole`; Fernweg `admin(...)`); „Paid now" zusätzlich wie jede Ausgabe `expenses.record_payment`. |
| Perioden | Kostendatum wie Reparaturkosten: nicht vor dem Buchungsstichtag, nicht im eingereichten/bezahlten VAT-Quartal. Änderungen der Ausgabe selbst behalten die Sperren von Expenses. |
| Transaktion | Ausgabe, Buchung, Zuordnung und Protokoll in EINER Transaktion (Primary `runOnPrimary`, PC2 `runRemoteCommand`); jeder Fehler → vollständiger Rollback inkl. Belegnummer. |
| Plattformen | Primary und PC2 mit derselben Hausfolge `changeItemCostsInHouse`; Fernbefehl `item_costs.change`, Lesebefehl `item_costs.product.get`. Keine neue Mobile-Funktion. |

## E1 — eigene Reparaturen künftig als Aufwand

* Stichtag `settings.repairs.own_cost_expense_since`, einmal beim ersten Start dieser Version gesetzt (`database.ts`), nie überschrieben.
* Eigene Reparatur **nach** dem Stichtag angelegt: Kosten Kategorie `RepairCosts` (Soll EXPENSES_OPERATING), kein `shiftOwnRepairCost`,
  keine Umgliederung eigener Arbeit auf INVENTORY, Werkstattgold an gemeinsam gekauften Artikeln nicht mehr aktiviert.
  Kosten auch nach dem Verkauf änderbar (kein `REPAIR_COST_ALREADY_SOLD`).
* Eigene Reparatur **vor** dem Stichtag angelegt (oder Datenbank ohne Stichtag): unverändert alte Form (Einstand) bis zu ihrem Ende.
  Nichts Historisches wird umgebucht.
* „RepairCosts" mit Bezug `repair` gehört der Reparaturzeile (`isBookedRepairCost`): Betrag/Kategorie/Löschen nur über die Reparatur.
* Kundenreparaturen unverändert (`RepairServiceCost` → COGS).

## Historie in Product Detail („Costs & History")

Ersetzt die bisherige „Repair History" (keine doppelte Liste): chronologisch Zusatzkosten, Arbeiten ohne Kosten, Reparaturen
(eigene mit ihren gebuchten Kosten, Kundenaufträge sichtbar aber nicht gezählt). Übersicht: Purchase Price, Total Additional
Expenses, Total Item Costs, Inventory Value, Actual Profit (nur nach Verkauf: netto Erlös − Einstand laut Rechnung − Zusatzkosten).
Alt aktivierte Reparaturkosten stehen schon im Einkaufspreis und werden **nicht** noch einmal gezählt (Hinweis in der Übersicht).

## Befund historische Daten (Prod-Kopie 2026-12-10_nach-v0.8.133, nur gelesen)

* Genau eine eigene Reparatur mit aktivierten Kosten: REP-2026-00052 an RLX-WCH-016 — EXP-16 (70) + EXP-17 (75), Kategorie Inventory.
  Einkaufspreis 3995 = Einkaufszeile PUR-2026-000019 (3850) + 145. Der ursprüngliche Einkaufspreis ist damit **eindeutig** aus der
  Einkaufszeile ableitbar (3850). Verkauft auf SINV-2026-000033, Steuerart ZERO (keine Margen-VAT-Wirkung).
* Keine Datenänderung, keine Schätzung. Kein offener Befund außer dieser Dokumentation.

## Tabelle

`item_cost_entries` (primary-only, kein Changelog wie `cost_corrections`): id, branch_id, product_id, entry_date, category, description,
amount (Anteil; 0 = ohne Kosten), expense_id, supplier_id, origin (CREATED / LINKED / NOTE), status (ACTIVE / REMOVED), action_id,
payload_hash, created/updated/removed _at/_by, remove_reason, revision.

## Tests

`test/item-costs/item-costs.test.ts` (Anlage, Replay, bezahlt, Aufteilung + Rundung, Verknüpfen, Arbeit ohne Kosten, Ändern,
Entfernen bezahlt/unbezahlt, Ausgabe ändern/löschen, Teil-/Vollverkauf, Gewinn, Reparaturen ohne Doppelbuchung, E1-Stichtag,
Rechte, Buchungsstichtag, VAT-Quartal, Rollback Primary + PC2, Verdrahtung).

Stand 11.12.2026: item-costs 59/0 (Marker ADDITIONAL_COSTS_AND_ITEM_HISTORY_PROVED); TS-Gate sauber; cargo bridge 44/0;
92 Nachbar-/Pin-Tests: 91 grün, r6e/credit-note-reversal 1 Fehler schon auf main (vat-correction.ts nicht eingeordnet, nicht von hier).
Nachgezogene Zählpins: Mutationen 139→140, REMOTE_OPS 227→229, Auskünfte 87→88 / typisiert 66→67, Tabellen 69→70 (primary-only 35→36).
Zwei-App-E2E test/e2e/item-costs.e2e.mjs (isoliert, Port 3011): 14/0 — Primary Add cost über zwei Artikel (15/15),
PC2 Add cost, Link expense, Work without cost, Remove (eigene Ausgabe storniert), Einkaufspreis/Los unverändert,
Hauptbuch ausgeglichen, vier item_costs.change vom PC2, kein lokaler DB-Zugriff am PC2.

## Recovery-Befund (Owner 11.12.2026) — BEHOBEN, released mit v0.8.134 (RECOVERY, b2-sync-integritaet-audit.md §15.3)

- **Backup/Restore: sicher.** Die Sicherung kopiert die ganze `lataif.db` (`src-tauri/src/media/backup.rs`); `item_cost_entries`
  ist darin enthalten, ein Restore bringt alle Zuordnungen und Arbeiten ohne Kosten vollständig zurück.
- **Ursprünglicher Befund (vor der Behebung, gilt NICHT mehr):** Wiederherstellung ausschließlich über den Sync-Server war nicht gesichert. `item_cost_entries` ist primary-only (kein Changelog),
  der Server hält nur synchronisierte Tabellen. Die Ausgaben selbst (`expenses`, Zahlungen, Hauptbuch) überleben; die Zuordnung
  Ausgabe ↔ Artikel, die Anteile und die Arbeiten ohne Kosten gingen verloren. Das gilt gleich für alle Primary-only-Tabellen
  (u. a. `cost_corrections`, `purchase_edits`, `vat_filings`).
- **Status: behoben**, released mit v0.8.134 (12.12.2026), in Produktion seit der Installation; erneut geprüft 13.12.2026 (R6, Test 16/0). `item_cost_entries` (und 9 weitere Primary-only-Geschäftstabellen)
  reisen über `src/core/sync/primary-mirror.ts` in den Server-Log: Trigger-Markierung je Zeile, Eintrag in der Vorgangsgruppe
  der Handlung (atomar mit Ausgabe und Hauptbuch), Bestand einmal als Schnappschuss. Wiederaufbau einer leeren DB nur aus dem
  Server bringt Zuordnungen, Anteile und Arbeiten ohne Kosten identisch zurück, ohne Doppelbuchung
  (test/b2-sync/r1-primary-mirror-recovery.test.ts R6). Hinweis: test/item-costs/item-costs.test.ts §1 prüft weiter
  „kein item_cost_entries-Eintrag“ — sein Gerüst legt die Spiegel-Trigger nicht an (nur Migrations-Literale).
