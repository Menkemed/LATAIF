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
| 7, 13 | Exporte | CSV trägt wie Excel/PDF Report, Zeitraum und Filter in der ersten Zeile | (Abschluss-Commit) |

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
- Bestandskorrekturen werden lokal gelesen (Primary, Filialansicht). Am PC2 steht ein Hinweis statt einer
  leeren Liste; eine neue Fernauskunft wurde bewusst nicht eingeführt (Registry/Rust unverändert).
- Keine Änderung an Lagerbuchungen, Steuerlogik, NBR-Exporten.

## Unverändert

- Umsatz, Gewinn und NBR-VAT zählen nur FINAL; UNPAID/PARTIAL bleiben ausgeschlossen.
- Listensummen sind Belegbeträge, kein buchhalterischer Umsatz.
- Scroll-Wiederherstellung zentral in `PageLayout`.

## Tests

`test/ux-0136/*` (reports-period, invoice-list, expense-purchase-lists, more-lists, inventory-movements),
`test/report-period-lists`. Angepasste Pins: `final-invoice-date/invoice-list-order` L10, `report-period-lists` P5c.
