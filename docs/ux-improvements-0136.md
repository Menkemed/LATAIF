# UX-Verbesserungen 0136 (Listen und Reports)

Stand 14.12.2026 · Branch `fix/kleine-korrekturen-0136` ab v0.8.135 (`2ba1ee48`) · lokal, nicht released.

## Umfang (Owner-Freigabe 1–13)

| Nr. | Bereich | Verhalten | Commit |
|---|---|---|---|
| K1 | Invoices / Business Reports | Datumsfilter in der Rechnungsliste; je Report anklickbare Listen des Zeitraums | `b439e83a` |
| 1–2, 9–10, 12 | Business Reports | ein Kalenderzeitraum für alle Reports (Today … Last Year, All Time, Custom; Woche Mo–So); Report, Zeitraum und Filter bleiben beim Zurückgehen; nur wirksame Filter sichtbar; Lieferantenfilter wirkt auf Expenses und Payables; Exporte enthalten die Einzellisten; doppelte Schlüssel in „Stock by Category" behoben | `9a7b02f1` |
| 3, 5, 11 | Invoices | CSV = angezeigte Liste; Summenzeile Total/Paid/Remaining („invoice amounts, not revenue"); sortierbare Spalten | `a240292e` |
| 4, 11 | Expenses, Purchases | Datumsfilter, Summen der angezeigten Liste (Stornierte ausgenommen), sortierbare Spalten | `3a31014a` |
| 6, 11 | weitere Listen | Datumsfilter: Banking, Credit Notes, Offers, Orders, Approval-Transfers, Consignment-Items, Scrap Trades; Collection sortierbar | `38adc725` |
| 8 | Inventory Report | Lagerbewegungen im Zeitraum (siehe unten) | `d64609ac` |
| 7, 13 | Exporte | CSV trägt wie Excel/PDF Report, Zeitraum und Filter in der ersten Zeile | `263da4f7` |
| 8 (PC2) | Inventory Report | Bestandskorrekturen am PC2 über den Primary (`stock_adjustments.period.get`) | (PC2-Parität) |

## Inventory — Lagerbewegungen (Owner-Entscheidung 14.12.2026)

- Abschnitte: Purchased Items, Sold Items, Customer Returns, Supplier Returns, Stock Adjustments.
- Quelle: nur die Belege. Einkauf (nicht Entwurf/storniert, Einkaufsdatum); Rechnung PARTIAL/FINAL/RETURNED
  (Rechnungsdatum); Kundenretoure APPROVED/REFUNDED/CLOSED; Lieferantenretoure CONFIRMED/COMPLETED;
  Bestandskorrektur POSTED (Geschäftstag, Abgang negativ, Berichtigung = Mengenänderung).
- Bewertung: heute gültiger Einkaufspreis des Artikels (Current Cost). Kein historischer Einstand, kein
  historischer Anfangs-/Endbestand, kein Bestandsjournal. Additional Costs sind nicht im Einkaufspreis.
- Zahlungsstatus spielt keine Rolle. Jede Belegzeile genau einmal. Eigener Bestand und Kommission getrennt
  summiert (nach Herkunft des Artikels). Service-Artikel und Bulk-Metall ausgenommen.
- Artikel und Belege anklickbar (Kundenretoure → Rechnung, Lieferantenretoure → Einkauf, Korrektur → Artikel).
- Aktueller Bestand und Lagerwert unverändert angezeigt.
- Bestandskorrekturen: Primary und Filialansicht lesen lokal; PC2 liest über die Fernauskunft
  `stock_adjustments.period.get` (Owner 14.12.2026, PC2-Parität). Der Primary führt dieselbe Funktion
  `postedStockAdjustmentsInPeriod` mit der Filiale des geprüften Absenders aus; Zeitraum nur im Format
  JJJJ-MM-TT. Reiner Lesevorgang: kein Schreibbefehl, keine Änderung an Sync-Verträgen, Buchungen oder Lager.
  Registry: TS `STORE_READ_OPS` + Rust `REMOTE_OPS` (229 → 230; 89 Auskünfte, 140 Buchungen unverändert).
- Keine Änderung an Lagerbuchungen, Steuerlogik, NBR-Exporten.

## Unverändert

- Umsatz, Gewinn und NBR-VAT zählen nur FINAL; UNPAID/PARTIAL bleiben ausgeschlossen.
- Listensummen sind Belegbeträge, kein buchhalterischer Umsatz.
- Scroll-Wiederherstellung zentral in `PageLayout`.

## Tests

`test/ux-0136/*` (reports-period, invoice-list, expense-purchase-lists, more-lists, inventory-movements),
`test/report-period-lists`. Angepasste Pins: `final-invoice-date/invoice-list-order` L10, `report-period-lists` P5c.

PC2-Parität (14.12.2026): `inventory-movements` 19/0 (P3, P6, P7: Lesepfad, Erlaubnislisten, kein Schreibbefehl);
Zwei-App-E2E `test/e2e/inventory-movements-pc2.e2e.mjs` 9/0 (isoliert, Port 3011: Primary und PC2 zeigen in allen
fünf Abschnitten dasselbe, nur gebuchte Korrekturen des Zeitraums, PC2 ohne lokale Datenbank und ohne Schreibbefehl,
Primary-Daten unverändert); Rust `bridge_tests` 43/0; Zählpins 229 → 230 / 88 → 89 Auskünfte in 28 Registry-Tests
(bridge, bulk-metal, media, old-stock, opening-accounting, r5c–r7b, sku-improvements, uiparity) — alle grün.
Exporte (CSV/Excel/PDF) im Preview erneut geprüft: Titel, Summen und Bewegungszeilen = Anzeige.

Die beiden Altfehler (auch auf `main` rot) sind behoben (14.12.). Beide waren veraltete Testerwartungen, kein Produktfehler:

- `r6e/credit-note-reversal` (jetzt 164/0): Die Bestandsliste aller Dateien, die `credit_notes` lesen, kannte `src/core/invoices/vat-correction.ts` (Correct VAT, v0.8.132) nicht. Der Code sperrt Correct VAT nur bei lebender Retoure (`status != 'REJECTED'`) oder wirksamer Gutschrift (`status != 'CANCELLED'`), genau wie Datumsverschiebung und Einstandsberichtigung. Eine stornierte Retoure samt Gutschrift sperrt also nicht mehr. Korrektur: Datei eingeordnet. Neue Prüfung, dass alle drei Sperren genau diese Bedingungen haben. Storno, VAT, Zahlungen, Hauptbuch und Bestand prüfen die übrigen 160 Fälle des Tests weiterhin unverändert.
- `preg5/mobile-consignment` (jetzt 113/0): Die festgehaltene Registry-Zahl 227 stammte von Correct VAT. Danach kamen genau drei Namen am Ende hinzu: `item_costs.change`, `item_costs.product.get` (b73b60b0) und `stock_adjustments.period.get` (091fd1e1). Korrektur: Zahl 230 mit Namen und Position der Zugänge und ohne Doppelte. Neue Prüfung, dass die fünf Consignment-Befehle in REMOTE_OPS stehen und weiter nur mit `canManageConsignments` erlaubt sind.

Nachbartests `test/r6e` und `test/preg5` (ohne E2E) 10/10 grün, TS-Gate grün.
Testgrenzen: `maint/changelog-schlankung` braucht ein Sicherungs-Manifest der Umgebung; die Preview-DB enthält nur
einen Verkauf — Einkauf, Retouren und Korrekturen sind über Knotentest und E2E geprüft, nicht im Preview.

## Testbereinigung 14.12. (V0136, Teilstand — Volllauf heute Nacht)

Produktfehler behoben:
- `1c1deca2` Rechnung nur aus Bulk-Zeilen: „Save Changes" blieb gesperrt (wartete auf die Artikelliste). bulk-metal-pc2 30/0.
- `d468765d` `repairs.add_material`: ein fachliches Nein (Kostendatum geschlossenes Quartal/künftig) meldete der PC2 als
  „No answer — unclear whether saved" und hielt einen ungeklärten Vorgang fest. Jetzt klares Nein. Pin r6d/gold-parity 304/0.

Veraltete Erwartungen (freigegebene Regeln): i1-i2 S4 §15.5-Kaskade; Duplikatsabfrage nur Marke+Seriennummer (v0.8.113);
Löschen nur Entwürfe (v0.8.124); VAT-Zahlung vor Quartalskosten (Owner 12.11.); Change method (v0.8.123); Zuschnitt (v0.8.129);
Lösung A (v0.8.125); E1-Stichtag; Stichtag je Datenbank; WITHOUT-ROWID-Tabelle product_models; Registry 230/140/89.
Testumgebung: Chip-Erkennung (WebView), frische Profile, Preflight `\\?\`, Rust-Temp-Ordner, Vite-Watcher (EPERM).

Einzeln grün: bulk-metal-pc2, i1-i2, consignment-duplicate-create, consignment-slices, pre-g5-mobile-consignment, r6b, r6d;
Node-Nachbarn (bridge, r6d, sync, repair) 44/44; TS-Gate 0. Commits `a8f9b07d`…`654d4702`.
Offen bis Nachtlauf: übrige angepasste E2E-Suiten (Commit `654d4702`, `c4eccfa3`), desktop-contract Gold-Schmuck „product not
created", collections-card-cache, inventory-modal, image-store-migration (Limit 50 min), old-version-release (IM_SNAP =
snap-2026-11-17T16-04-58), mobile-price-lock/pre-destructive (Anmeldemaske nach Neustart), r4c (Rechnungsliste Klick), pp14
(Treiberabsturz), consignment-payout-edit. E2E-Builds vor dem Nachtlauf neu bauen (d468765d ist Frontend).
