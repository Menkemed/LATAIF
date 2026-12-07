# Artikelauswahl ohne belegte Stücke + interne VAT-Anzeige (07.12.2026, nach v0.8.127)

Nur Anzeige und Auswahl. Rechnungsbetrag, Kundenzahlung, PDF, Buchungen, VAT-Abrechnung und NBR-Export sind unverändert.
Die harte Bestandsprüfung beim Speichern (`assertLotsConsumable`, je Los summiert) bleibt unverändert.

## 1. Interne VAT-Anzeige (InvoiceCreate, „3 · PRICING" und Summary)

| Rechnung | Anzeige |
|---|---|
| nur Standard VAT | wie bisher |
| mit Margin-Zeilen | `+ Margin VAT (internal)` (Summary: `(int.)`) |
| gemischt (VAT + Margin) | zusätzlich `= Total VAT (internal)` = VAT + Margin VAT |
| ZERO | keine Zusatzzeile |
| negative Marge | Margin VAT = 0 → keine Zusatzzeile (erwartet) |

Quelle: `internalVatAmount` der bestehenden Zeilenberechnung (`vatEngine.calcMarginFromNet`), keine eigene Formel.
Ein Wechsel der VAT-Art hält den Kundenbetrag (Zeilentotal); die Margin VAT folgt daraus.

## 2. Artikelauswahl — gemeinsame Grundlage `src/core/stock/pick-availability.ts`

Rein, ohne Datenbank: `usedByProduct`, `remainingFor`, `pickableFor`, `inOtherLine`, `assignLots`, `lotRestFor`.

- **Invoice (neu + Edit):** ein Artikel, dessen Stücke die anderen Zeilen schon ganz belegen, fehlt in der Auswahl;
  bei mehreren Stück steht `stock <Rest> (<n> on this invoice)`. Nach Entfernen/Reduzieren sofort wieder da.
  Edit: eine gespeicherte Zeile zählt nur ein Mehr gegenüber ihrer gebuchten Menge (ihre Stücke sind schon aus dem Los).
  Lose: ausdrücklich gewählte Lose zuerst, dann je Zeile das erste Los mit genug Rest — ein von früheren Zeilen
  ausgeschöpftes Los wird nicht mehr automatisch gewählt (vorher nahm jede Zeile das erste Los; zwei Zeilen desselben
  Artikels auf zwei Einkäufen je 1 Stück scheiterten beim Speichern). Die Los-Auswahl zeigt `· n free`.
- **Order:** nicht an den Bestand gebunden (Nachbestellung) → ein Artikel nur in einer Zeile (`inOtherLine`), mehr
  Stücke über die Menge.
- **Offer, Agent Transfer (Approval), Production:** Mehrfachauswahl je Artikel (Set) bzw. Angebot schließt schon
  benutzte Artikel aus (`OfferDetail.availableProducts`) — ein Artikel kann dort nicht doppelt gewählt werden; keine
  Änderung, keine zusätzliche Sperre (Offer reserviert nichts).

## Prüfungen

- `node test/stock/pick-availability.test.ts` — 16/0
- `node test/product-search/unified-picker-search.test.ts` — 22/0 (Pin auf `productOptionsForLine`)
- E2E `test/e2e/invoice-pick-availability.e2e.mjs` — 103/0, Primary + PC2, echte Maus (Einzelstück, mehrere Stück,
  zwei Lose, Entfernen/Ändern, neue und bearbeitete Rechnung, Order, Standard/Margin/gemischt/ZERO/negative Marge,
  VAT-Art-Wechsel, Menge)
- E2E `test/e2e/invoice-line-description.e2e.mjs` — 157/0 (selber Build)
- TS-Gate `tsc -p tsconfig.app.json` grün
