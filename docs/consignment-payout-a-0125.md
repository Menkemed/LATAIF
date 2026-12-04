# Consignment Payout vereinfacht — Lösung A (v0.8.125)

Stand 04.12.2026, Branch `feature/product-search-unified` auf v0.8.124 (`93c1e743`). Owner-Entscheidung: **Lösung A**. Noch nicht released, nicht installiert.
Diese Datei ist die verbindliche Stelle für die Regel. Der Vertrag der gemischten Rechnung (`docs/mixed-invoice-contract.md`, E9) verweist hierher.

## 1. Die Regel

Bei fest vereinbartem Einlieferer-Betrag (Agreed + Excess, Kosten-Split mit Boden) trägt der automatisch erzeugte Einkauf beim Einlieferer **immer die vereinbarte Auszahlung**, unabhängig vom Verkaufspreis.

| Agreed Price | Selling Price | Einkauf | Ergebnis vor VAT und Gebühren |
|---:|---:|---:|---:|
| 350 | 500 | 350 | +150 |
| 350 | 350 | 350 | 0 |
| 350 | 250 | 350 | −100 |

- Es entsteht **keine ConsignorLoss-Ausgabe** mehr (Verkauf, gemischte Rechnung, Handy, Korrektur).
- Die ganze Verbindlichkeit steht am Einkauf. Bezahlt wird über die normalen Einkaufszahlungen: Teilzahlung und volle Auszahlung.
- Der Verlust ist der **negative Rohertrag** der Rechnungszeile: Los und Wareneinsatz entsprechen der Auszahlung (350), der Umsatz ist 250. Er wird nicht doppelt gebucht.
- In der Auswertung bleibt der Verlust sichtbar: als negative Marge der Zeile und als negative Provision der Kommission (`commission_amount` −100, `payout_amount` 350).
- Die Bestätigung der Unterdeckung bleibt Pflicht (`acknowledgeShortfall`, `SALE_BELOW_FLOOR`); der Text sagt jetzt „LATAIF's loss on the sale".
- Das Prozentmodell hat keinen Boden und bleibt unverändert, ebenso Agent Sale und Additional Costs.

Die eine Stelle im Code: `consignorPurchaseAmount()` in `src/core/invoices/mixed-invoice.ts` gibt `econ.payout` zurück. Daraus rechnen der Verkauf (`consignmentStore.recordSales`), die Korrektur (`mixed-invoice-correction.ts`), die Masken und `consignorLotCost` (Los, Wareneinsatz, Margen-VAT).

## 2. VAT (tatsächlich geprüft)

- **Margin:** Die Margen-VAT ist f(Preis, Einstand); eine negative Marge ergibt 0. Bei einer Unterdeckung war sie vorher 0 (Einstand = Preis) und ist jetzt 0 (Einstand > Preis), also unverändert. Mit Gewinn bleibt sie unverändert: (Preis − Auszahlung) / 11.
- **VAT 10 % auf dem Verkauf:** Sie hängt nur am Verkaufspreis (700 → 63,636), mit und ohne Verlust unverändert.
- **Einkaufs-VAT 10 % des Einlieferers** (er stellt eine Steuerrechnung): **Das ist die echte Änderung.** Die Vorsteuer wird jetzt aus der vollen Auszahlung gerechnet (1.000 → 90,909) statt aus dem Verkaufspreis (700 → 63,636). Los und Wareneinsatz sind netto 909,091. Das ist fachlich richtig, wenn die Steuerrechnung über die volle Auszahlung lautet. Bitte mit dem Buchhalter bestätigen.
- **NBR-Export:** Er meldet die gespeicherte Zeilen-VAT. Für Margin ist es dieselbe Zahl, die die Engine aus Preis und Einstand rechnet (`test/vat/margin-vat-consistency.test.ts`, Unterdeckung jetzt Einstand 1.000, VAT 0).

## 3. Betroffene Abläufe

| Ablauf | Verhalten ab v0.8.125 |
|---|---|
| Record Sale / Multi-Sale / Handy / gemischte Rechnung | Einkauf = Auszahlung, keine Ausgabe; ein Einkauf je Einlieferer (mehrere Artikel = mehrere Zeilen) |
| Rechnungsänderung (Preis, Nachlass, Steuerart) | Die geänderte Zeile: Einkauf = Auszahlung, Wareneinsatz folgt, keine Ausgabe |
| Zeile entfernen / Cancel Sale / Post-Sale Return | Wie bisher über den Einkauf (es gibt keine Ausgabe mehr zu stornieren) |
| Teilzahlung / volle Auszahlung | Normale Einkaufszahlungen |
| Supplier Account / Consignor Statement | Die Schuld steht ganz am Einkauf; Alt-Ausgaben erscheinen weiter, bis sie umgestellt sind |
| PC2 / alte Fernbefehle | Der Primary entscheidet. Ein alter PC2 erzeugt über den neuen Primary nie eine Ausgabe. Das neue Feld `migrateConsignorLoss` reist nur mit, wenn es gesetzt ist, und der Parser prüft es streng |

## 4. Alt-Fälle (bis v0.8.124) und Korrekturweg

Alt-Fall bedeutet: Einkauf = Verkaufspreis plus ConsignorLoss-Ausgabe über die Differenz.

- **Unverändert:** Er bleibt, wie er ist. Es gibt keine automatische Massenkorrektur, auch nicht beim Start.
- **Geänderte Alt-Zeile** (Preis oder Steuerart in der Rechnungskorrektur): Sie folgt der neuen Regel. Der Einkauf wird zur Auszahlung, die Ausgabe geht auf 0. Ist die Ausgabe schon (teil)bezahlt, gilt die Pflichtwahl Guthaben oder Rückforderung (E5/E9, wie die Custom-Order-Kosten).
- **Ausdrückliche Umstellung** über „Edit Invoice": Auf der Kommissionskarte erscheint der Hinweis „old consignor loss expense …". Der Haken „Move it into the consignor purchase (ADMIN)" schickt `migrateConsignorLoss: [consignmentId]` mit derselben Korrektur (`correctMixedInvoiceOnPrimary` bzw. `invoices.update`). Dabei gilt:
  - nur ADMIN (`CONSIGNOR_LOSS_MIGRATION_ADMIN`);
  - nur eine bleibende Zeile mit aktiver Alt-Ausgabe (`CONSIGNOR_LOSS_NOT_LEGACY`), nur eine unbezahlte Ausgabe (`CONSIGNOR_LOSS_MIGRATION_PAID`, dann der Buchhalter);
  - eine Transaktion: Gegenbuchung und Neubuchung am Originaltag (`mirrorOriginalDates`), Eröffnungsstichtag und eingereichte VAT-Quartale geprüft (`assertCorrectionDates`);
  - Fassungsschutz für Rechnung, Kommission und Einkauf;
  - Protokoll `mixed_invoice_correction` mit `lossMigrated` und Grund.

### SINV-2026-000058 / CON-2026-00006 (Produktion)

Lesend inventarisiert am 04.12.2026 auf einer stabilen Kopie (`scratchpad/v0125/inventar-loss.cjs`). Der Fall ist der **einzige** ConsignorLoss-Fall der Datenbank:

| | Ist |
|---|---|
| CON-2026-00006 | consignor_fixed, Agreed 350, verkauft 250, Status sold |
| SINV-2026-000058 | FINAL, Brutto 780 (gemischt), bezahlt 780, 28.11.2026; Kommissionszeile ZERO 250, Wareneinsatz 250 |
| PUR-2026-000054 | UNPAID 250 (ZERO), 28.11.2026 |
| EXP-2026-000056 | ConsignorLoss 100, PENDING, unbezahlt, 28.11.2026 |

Probelauf **nur auf einer Kopie** (`scratchpad/v0125/probe-con6.ts`) über denselben Hausweg wie die Maske. Ergebnis:
- PUR-2026-000054 ist derselbe Einkauf (Nummer, Datum 28.11.) und trägt jetzt 350, unbezahlt.
- EXP-2026-000056 ist CANCELLED.
- SINV-2026-000058 bleibt unverändert: Nummer, Status, Brutto 780, VAT 4,546, bezahlt 780, Datum, Endrechnungsdatum.
- Die Kommissionszeile hat jetzt Wareneinsatz und Los 350.
- Die Gesamtverbindlichkeit ist unverändert, und das Ergebnis ist unverändert: Der Verlust 100 wandert von der Ausgabe in den Wareneinsatz.
- VAT (Ausgang, Vorsteuer, Margen-VAT) ist unverändert, das Hauptbuch ausgeglichen.
- Alle Gegen- und Neubuchungen tragen den 28.11.2026.

**Durchführung in Produktion (erst nach Release und Installation, nur auf Ansage):**
1. SINV-2026-000058 öffnen und „Edit" wählen.
2. Auf der Karte CON-2026-00006 den Haken „Move it into the consignor purchase" setzen.
3. Einen Grund eingeben und speichern.

Voraussetzungen: ADMIN, EXP-56 weiter unbezahlt, Q4/2026 nicht eingereicht.

## 5. Tests

- Neu: `test/v0125/consignment-payout-a.test.ts` (89/0). Darin:
  - §1 Gewinn, Nullmarge und Verlust, jeweils Primary und PC2;
  - §2 VAT (Margin, VAT 10 %, Einkaufs-VAT, NBR/Engine);
  - §3 gemischte Rechnung mit zwei Artikeln eines Einlieferers, Teil- und Vollzahlung;
  - §4 Rechnungsänderung (Preis, Nachlass, Entfernen; Primary und PC2);
  - §5 Cancel Sale und Rückgabe;
  - §6 Umstellung des Alt-Falls wie CON-6 (Primary und PC2, ADMIN-Sperre, Originaltage, Protokoll, zweites Mal ⇒ Nein);
  - §7 bezahlte Alt-Ausgabe, VAT-Quartalssperre, geänderte Alt-Zeile, strenger Fernrumpf;
  - §8 Quelltext.
- Alt-Fälle werden echt mit der Verkaufsfolge von v0.8.124 angelegt (`test/v0125/_legacy0124/`, unverändert aus `93c1e743`, nur die Importpfade angepasst).
- Angepasst auf die neue Regel (vorher galt die alte Regel als Pin):
  - `test/p4/mixed-invoice-correction.test.ts`: §5 neu; §5a/§5b auf echten Alt-Fällen. Entfallen ist der Unterfall „schon verrechnete Überzahlung ⇒ ORDER_COST_OVERPAY_USED", weil eine Alt-Ausgabe nach der ersten Änderung 0 ist und nicht mehr wächst.
  - `test/bridge/lifecycle-actions.test.ts`
  - `test/consignment-multi-sale/multi-sale-d3.test.ts`
  - `test/p5/consignment-quantities.test.ts`
  - `test/r5f/returns-consignment-parity.test.ts` (der Abbruchpunkt der Unterdeckung liegt jetzt beim Kommissionsstatus statt bei der Ausgabe)
  - `test/vat/margin-vat-consistency.test.ts`
- Nachbarlauf (alle Tests mit Bezug zu Kommission, gemischter Rechnung, NBR oder VAT-Engine; kein vollständiger Sweep): **116/117 grün**, TS-Gate `tsconfig.app.json` grün. Der eine Fehler ist der vorbestehende unten.
- Vorbestehend, nicht durch v0.8.125: `test/invoice-edit/invoice-paid.test.ts` bricht mit `PAYMENT_METHOD_REASON_REQUIRED` ab. Das passiert auch auf unverändertem HEAD `93c1e743` (Grund seit v0.8.123 Pflicht). Dazu kommen die drei bekannten aus `docs/invoice-agent-overview-0124.md` §7.

## 6. Offen

- **Buchhalter:** Einkaufs-VAT 10 % auf der vollen Auszahlung (§2) bestätigen.
- **E2E/Preview** der Maske (Hinweis und Haken der Umstellung) steht noch aus. Abnahme laut Freigabe-Regel per Preview mit echter Maus und Tastatur.
- Release-Build, Veröffentlichung, Installation und die Durchführung von CON-6 nur auf Ansage.
