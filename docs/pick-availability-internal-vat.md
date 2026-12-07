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

## 3. Offer — derselbe Artikel in mehreren Angeboten (v0.8.128)

- **Anbietbar** (`offer-rules.isOfferableStock`): `in_stock` oder `offered`. Verkauft, reserviert, beim Agenten,
  in Reparatur, Kommission usw. bleiben ausgeschlossen. Ein offenes Angebot blockiert den Artikel nicht mehr für
  weitere Angebote (New Offer und „Add product" am Angebot).
- **Kein Bestand:** „offered" ist nur eine Kennzeichnung. Lose, Menge und die Bestandsprüfung der Rechnung sind
  unverändert; ein „offered" Artikel bleibt auf Rechnungen verkaufbar.
- **Freigabe** (`src/core/offers/offered-status.ts`): zurück auf `in_stock` erst, wenn KEIN anderes offenes Angebot
  (draft/sent/viewed/accepted ohne gültige Rechnung) den Artikel führt — gleich für Ablehnen, Ablaufen
  (`daily-sweep`), Zeile im Entwurf entfernen und Löschen (Primary-only). Vorher setzte jedes dieser Ereignisse den
  Artikel zurück, auch wenn ein anderes Angebot noch offen war; Ablaufen und Löschen ließen ihn dagegen für immer
  „offered".
- **Umwandeln:** unverändert über `createDirectInvoice`. Nach dem Verkauf aus einem Angebot scheitert das Umwandeln
  eines weiteren Angebots für dasselbe Stück an der bestehenden Bestandsprüfung (`STOCK_UNAVAILABLE`), keine
  Rechnung, kein Doppelverkauf. Ablehnen danach ändert den verkauften Artikel nicht.
- **Doppelter Artikel in EINEM Angebot:** schon im gemeinsamen Kern abgelehnt (`offer-rules.linesOf` →
  `OFFER_DUPLICATE_PRODUCT`) für Anlegen und Bearbeiten, Primary, PC2 und Fernbefehle gleich, vor jedem Schreiben
  (keine Teiländerung, keine Nummer verbraucht). Ein früherer Bericht vom 07.12. sagte fälschlich, der Kern prüfe das
  nicht.

## Prüfungen

- `node test/stock/pick-availability.test.ts` — 16/0
- `node test/product-search/unified-picker-search.test.ts` — 22/0 (Pin auf `productOptionsForLine`)
- E2E `test/e2e/invoice-pick-availability.e2e.mjs` — 103/0, Primary + PC2, echte Maus (Einzelstück, mehrere Stück,
  zwei Lose, Entfernen/Ändern, neue und bearbeitete Rechnung, Order, Standard/Margin/gemischt/ZERO/negative Marge,
  VAT-Art-Wechsel, Menge)
- E2E `test/e2e/invoice-line-description.e2e.mjs` — 157/0 (selber Build)
- TS-Gate `tsc -p tsconfig.app.json` grün
- Offer (v0.8.128): `node test/r6e/offer-parity.test.ts` — 185/0, neu §8 (mehrere Angebote, PC2-Anlegen und
  -Umwandeln, Duplikat Primary/PC2/Bearbeiten ohne Teiländerung, Ablehnen/Entfernen/Ablaufen/Löschen bei weiterem
  offenem Angebot, kein Doppelverkauf nach Umwandlung); E2E `invoice-pick-availability` 109/0 mit Szene OFFER
  (derselbe Artikel zwei Kunden, Primary + PC2). Löschen ist per Unit-Test am echten Store geprüft, nicht im E2E.
