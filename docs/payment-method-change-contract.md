# Change payment method — Vertrag (v0.8.123/v0.8.124, Owner-Freigaben 03.12. und 04.12.2026)

Kanonische Beschreibung der Korrektur des Zahlungswegs einer bereits gebuchten Zahlung. Code: `src/core/payments/payment-method-change.ts` (EIN Kern + je Art ein Adapter), `src/core/payments/payment-method-house.ts` (Primary), `src/core/bridge/payment-method-commands.ts` (PC2), UI `src/components/payments/ChangePaymentMethod.tsx`.

## Umfang (21 Arten; v0.8.124: + `purchase_return_repayment`, `bank_transfer` = 23)

| Art (`kind`) | Zeile | Quelle im Hauptbuch | Wege | Maske |
|---|---|---|---|---|
| `purchase` | `purchase_payments` | `PURCHASE_PAYMENT` | cash, bank, benefit | PurchaseDetail → Payments |
| `expense` | `expense_payments` | `EXPENSE_PAYMENT` | cash, bank, benefit | Expenses → Edit Expense → Payments |
| `invoice` | `payments` | `PAYMENT` | cash, bank, benefit, card (normal/amex/debit) | InvoiceDetail → Manage payments |
| `repair` | Spalten an `repairs` (`customer_payment_ledger_id`) | `REPAIR_PAYMENT` | cash, bank, benefit, card | RepairDetail → Customer paid with |
| `order` | `order_payments` | `ORDER_PAYMENT` | cash, bank, benefit, card | OrderDetail → Payments |
| `agent_settlement` | `agent_settlement_payments` | `AGENT_SETTLEMENT` | cash, bank, benefit | Banking |
| `agent_share` | `agent_share_movements` (PAYMENT, REPAYMENT) | `AGENT_SHARE` | cash, bank, benefit | Agent → Share-Panel |
| `partner` | `partner_transactions` | `PARTNER_TX` | cash, bank, benefit | Banking |
| `partner_item` | `item_partner_movements` (CONTRIBUTION, PAYOUT) | `PARTNER_ITEM` | cash, bank, benefit | Banking |
| `metal` | `metal_payments` | `METAL_PAYMENT` | cash, bank, card (ohne Gebühr, wie beim Erfassen) | Banking |
| `loan` | `debts.source` | `LOAN` | cash, bank, benefit | Banking |
| `loan_payment` | `debt_payments` | `LOAN_PAYMENT` | cash, bank, benefit | Banking |
| `tax` | `tax_payments` | `TAX_PAYMENT` | cash, bank | Analytics → Finance → VAT-Quartal |
| `customer_credit_refund` | `customer_credit_refunds` | `CUSTOMER_CREDIT_REFUND` | cash, bank, benefit | Banking |
| `supplier_credit_refund` | `supplier_credit_refunds` | `SUPPLIER_CREDIT_REFUND` | cash, bank, benefit | Banking |
| `supplier_prepayment` | `supplier_credits` (Weg = lebende Geldzeile) | `SUPPLIER_PREPAYMENT` | cash, bank, benefit | Banking |
| `scrap` | `scrap_trade_payments` (Altgold, je Teilzahlung) | `SCRAP_TRADE` (nur die eine Geldzeile) | cash, bank, benefit | Banking |
| `order_cancel_refund` | keine (Weg nur in der Buchung; Kennung = Auftrag) | `ORDER_CANCEL` / `refund:<Auftrag>` | cash, bank, benefit | Banking |
| `sales_return_refund` | `sales_returns.refund_method` + `credit_notes.refund_method` | `CREDIT_NOTE` (Geldzeile) + getragene Kartengebühr `REFUND` `cardfee-refund:<Rückgabe>:…` | cash, bank, benefit | Banking |
| `purchase_return_refund` | `purchase_returns.refund_method` | `PURCHASE_RETURN` (Erstattung + erstattete Zusatzkosten) | cash, bank, benefit | Banking |
| `consignment_payout` | (a) `consignments.payout_method` (letzte Auszahlung) · (b) `purchase_payments` am Einlieferer-Einkauf | (a) `CONSIGNMENT_PAYOUT` · (b) `PURCHASE_PAYMENT` | cash, bank, benefit | (a) Banking · (b) PurchaseDetail → Payments |

Banking ist die gemeinsame Maske für die meisten Arten, am Primary und am PC2 (über `store.banking.get`). Eine Zeile trägt `change` nur, wenn sie eine korrigierbare Geldzahlung ist.

## Regeln (für alle Arten gleich)

- Kennung, Nummer, Betrag und Zahltag der Zahlung bleiben gleich.
- Die alte Buchung wird am ORIGINALTAG gegengebucht (`reverseSource` mit `mirrorOriginalDates`). Danach werden dieselben Zeilen am selben Tag neu gebucht, nur das Geldkonto ist getauscht (cash→CASH, bank→BANK, benefit→BENEFIT, card→CARD_CLEARING). Gegenparteien, Splits und Metadaten bleiben erhalten. Bestehende Buchungszeilen werden nie geändert.
- Buchungen mit mehreren Geldzeilen (Altgold mit Teilzahlungen) tauschen genau die eine Zeile der Zahlung, erkannt an Konto, Betrag, `meta.kind` und `meta.method`. Bei der Einkaufsrückgabe wechseln Erstattung und erstattete Zusatzkosten gemeinsam (derselbe Weg).
- Abhängige Buchungen: Bei der Verkaufsrückgabe wechselt die vom Kunden getragene Kartengebühr (`REFUND`, Soll Kasse/Bank) mit, ebenfalls am Originaltag. Nach Benefit ist das abgelehnt (`REFUND_CARD_FEE_LINKED`). Ihre Tage zählen für Stichtag und VAT-Sperre.
- `meta.method` und `meta.refundMethod` der neu gebuchten Zeilen tragen den neuen Weg.
- Der Grund ist Pflicht (höchstens 500 Zeichen). Er steht im Audit (`audit_log`, `field_name = 'payment_method'`, alter/neuer Weg, Grund, Art). Beim Einkauf zusätzlich `purchase_edits` mit `kinds = 'PAYMENT_METHOD'`.
- Fassung:
  - Arten mit Fassungsspalte (Einkauf, Ausgabe, Rechnung, Reparatur, Auftrag, Agentenabrechnung, Agentenanteil, Metall, Darlehen, Darlehensrückzahlung, Altgold `version`, Auftragsstorno-Erstattung `orders`, Verkaufsrückgabe `sales_returns`, Kommission `consignments` bzw. `purchases`) verlangen am PC2 `expectedRevision`.
  - Arten ohne Fassungsspalte (Partner, Partner-Artikel, Steuer, Kunden-/Lieferantenerstattung, Lieferantenvorauszahlung, Einkaufsrückgabe) verlangen am PC2 `expectedMethod`, also den Weg, den die Maske gesehen hat.
  - Veraltet ⇒ `RECORD_CHANGED`. Ein wiederholter Auftrag liefert das eingefrorene Ergebnis, nichts wird doppelt gebucht.
- Sperren: Buchungsstichtag (`CORRECTION_BEFORE_OPENING_CUTOFF`) und gemeldete oder bezahlte VAT-Quartale (`VAT_PERIOD_FILED`). Geprüft werden die Tage der Buchungen und der alten Kartengebühr.
- Bankabgleich: LATAIF hat keinen Bankabgleich. Sollte er kommen, muss er hier eine Sperre bekommen.
- Recht: nur ADMIN (`owner()` / `perm.isOwner`). MANAGER ist ausgeschlossen.
- Sync, nach `sync-business-schema.json`:
  - Tabellen, die nur `insert` erlauben (`expense_payments`, `debt_payments`, `metal_payments`, `agent_settlement_payments`), melden die geänderte Zeile als `insert` (beim Empfänger ein Upsert).
  - Tabellen außerhalb des Vertrags (`tax_payments`, `agent_share_movements`, `item_partner_movements`, Erstattungen, Altgold) melden keine Zeile, wie beim Erfassen. Abgeglichen wird die Buchung.
  - `sales_returns`, `credit_notes`, `purchase_returns`, `consignments` und `purchase_payments` melden die geänderte Zeile als `update` (erlaubt).
- Alles läuft in EINER Transaktion: Hauptbuch, Gebühr, Agentenanteil, Zeile, Kopf, Audit und Sync-Protokoll. Ein Fehler nimmt alles zurück.

## Kartengebühren

- Kartengebühren gibt es nur bei Rechnung, Reparatur und Auftrag (`CARD_FEE_KINDS`). Metall per Karte bucht keine Gebühr, wie beim Erfassen.
- Die Sätze sind die bestehenden: normal und Amex mit eingebautem Rückfall, Debit nur mit gespeichertem Satz. Ohne Debit-Satz kommt `CARD_FEE_NOT_CONFIGURED`.
- Weg weg von der Karte, oder Kartenart gewechselt: Die alte `CardFees`-Ausgabe wird `CANCELLED`. Ihre Buchung wird am Originaltag gegengebucht.
- Weg zur Karte: Eine neue Gebühr wird mit `created_at` der Zahlung am Zahltag gebucht. Pro Zahlung gibt es höchstens eine aktive Gebühr. Mehrere geben `CARD_FEE_AMBIGUOUS`. Eine schon erstattete Gebühr gibt `CARD_FEE_REFUNDED`.
- „I collected from customer" mit Deduct Card Fees: Der Agentenanteil wird neu gerechnet (`reconcileAgentShare`, Differenzbuchung am Zahltag).

## Ausgeschlossen (kein Geld oder kein eigener Zahlungsdatensatz)

- Guthaben (`credit`), Verrechnungen (`debt_offset`, `purchase_offset`, `partner_offset`, `offset`) und Anrechnungen (`order_deposit`) geben `PAYMENT_NOT_MONEY`. Ebenso ausgeschlossen:
  - eine Partner-Artikel-Verrechnung;
  - eine Lieferantenvorauszahlung aus Einkauf oder Rückgabe.
- Ebenfalls ausgeschlossen:
  - stornierte Zahlungen (`PAYMENT_VOIDED`) und stornierte Belege (`DOCUMENT_CANCELLED`);
  - die Zahlung am automatischen Einkauf einer Kommission als Art `purchase` (`PAYMENT_CONSIGNMENT`): sie wechselt als `consignment_payout`; umgekehrt gibt ein normaler Einkauf als `consignment_payout` `PAYMENT_NOT_FOUND`;
  - eine Erstattung AUF die Karte bei der Verkaufsrückgabe (`PAYMENT_CARD_REFUND`): dort hängt die Gebührenerstattung des Kartenanbieters am Weg;
  - die Auftragsstorno-Erstattung eines nicht stornierten Auftrags (`PAYMENT_NOT_FOUND`) und ein als Guthaben behaltener oder verfallener Storno (`PAYMENT_NO_LEDGER`);
  - eine noch nicht ausgezahlte Verkaufsrückgabe (`PAYMENT_NO_LEDGER`), eine abgelehnte Verkaufsrückgabe oder stornierte Einkaufsrückgabe (`DOCUMENT_CANCELLED`), eine zurückgenommene Kommissionsauszahlung (`PAYMENT_VOIDED`);
  - Kartengebühren selbst (`PAYMENT_CARD_FEE`);
  - abgerechnete Reparaturen, übertragene Anzahlungen und eine schon in Rechnung gestellte Agentenabrechnung (`PAYMENT_ON_INVOICE`).
- Eine Zahlung ohne lebende Buchung gibt `PAYMENT_NO_LEDGER`. Eine unerwartete Buchungsform gibt `PAYMENT_LEDGER_UNEXPECTED`.
- Bewusst nicht enthalten:
  - Interne Umbuchung Kasse↔Bank (`BANK_TRANSFER`): Sie ist selbst eine Wegbuchung.
  - Die Rückzahlung an den Lieferanten beim Storno einer Einkaufsrückgabe (`refund_repaid_*`): sie wird beim Storno bestätigt, nicht als eigene Zahlung geführt.

## Kommission (nur der Weg)

- Geändert wird ausschließlich der Zahlungsweg einer Auszahlung an den Einlieferer. Eigentum, Verkauf, Abrechnung, Status, Betrag und Ware der Kommission bleiben unberührt. Agent Sale bleibt getrennt (eigene Arten `agent_settlement`, `agent_share`).
- (a) „Pay Out Consignor" ohne Rechnung: Kennung = `source_id` der `CONSIGNMENT_PAYOUT`-Buchung (je Teilauszahlung). `consignments.payout_method` zeigt danach den Weg der letzten lebenden Auszahlung (`bank` als `bank_transfer`, wie beim Auszahlen). Eine spätere Rücknahme (`reverseConsignmentPayouts`) kehrt den berichtigten Weg um.
- (b) Verkauf mit Rechnung: die Zahlung am automatischen Einkauf beim Einlieferer (Kopf `source_consignment_id` oder Notiz „Consignor payout"), wie ein Einkauf, Audit-Modul Consignment.
- Banking zeigt jede lebende Auszahlungsbuchung als eigene Zeile (Tag, Konto, Betrag aus dem Hauptbuch, auch Teilauszahlungen). Nur eine bezahlte Kommission ohne solche Buchung (Altbestand) bleibt eine Sammelzeile ohne Knopf.
- Banking zeigt neu auch die Erstattung aus dem Storno eines Auftrags (`ocref-<Auftrag>`, Abfluss). Der Saldo kam schon immer aus dem Hauptbuch.

## Bestehende Wege (kein Umgehen)

- `invoiceStore.updatePayment` und `invoices.update_payment`: Ein Wegwechsel braucht einen Grund und läuft nie zusammen mit Betrag, Datum oder Notiz (`PAYMENT_METHOD_CHANGE_ALONE`). Ein alter PC2 ohne Grund bekommt `PAYMENT_METHOD_REASON_REQUIRED`.
- Reparatur „Save" (`updateRepair`, auch `repairs.update` vom PC2 und vom alten PC2):
  - Eine GEBUCHTE Kundenzahlung wechselt Weg oder Kartenart nicht mehr ⇒ `REPAIR_PAYMENT_METHOD_VIA_CHANGE_METHOD`, nichts wird geändert.
  - Die erste Erfassung und das Entfernen („None") bleiben wie bisher.
  - In der Maske sind die anderen Wege gesperrt (`data-repair-paid-from-locked`).
- Darlehen „Edit" (`updateDebtInHouse`, auch `debts.update`): Das Konto eines gebuchten Darlehens wechselt nicht mehr ⇒ `DEBT_METHOD_VIA_CHANGE_METHOD`. Betrag, Gegenpartei und Fälligkeit bleiben wie bisher. Ein Altdarlehen ohne Buchung bleibt frei.
- Altgold „Edit" (`updateScrapTradeInHouse`, auch der Fernbefehl vom PC2 und vom alten PC2): Der Weg einer GEBUCHTEN Teilzahlung wechselt nicht mehr ⇒ `SCRAP_PAYMENT_METHOD_VIA_CHANGE_METHOD`, nichts wird geändert. Verglichen wird je Richtung und Position. Teilzahlungen hinzufügen, entfernen oder im Betrag ändern bleibt wie bisher. In der Maske sind die anderen Wege gebuchter Teilzahlungen gesperrt (`data-scrap-pay-locked`).
  - Grenzfall: Wird eine Teilzahlung entfernt, rücken die folgenden eine Position nach vorn. Hat die nachrückende einen anderen Weg, wird das Speichern abgelehnt. Dann die Teilzahlung im Betrag auf die andere umlegen oder den Weg vorher per „Change method" angleichen.

## Fernbefehl

```
payments.change_method  {kind, paymentId, newMethod: cash|bank|benefit|card, cardBrand?: normal|amex|debit, reason, expectedRevision?, expectedMethod?, newFromMethod? (nur bank_transfer)}
```

Registry 226 (Buchungen 138), unverändert seit dem ersten v0.8.123-Stand. Rust führt nur den Namen, ohne Änderung.

Beweise:
- `test/payment-method/payment-method-change.test.ts` (alle 21 Arten, Sync-Vertrag, PC2-Pflichtfelder, Wächter, Altgold-Sperre)
- `test/e2e/payment-method-change.e2e.mjs` (Primary + PC2, Sync-Beleg, Banking, Analytics, Reparatur-Sperre)

Der Referenzfall PUR-50 ist nur mit Testdaten nachgestellt. Der Produktionsfall bleibt unberührt.

## v0.8.124 — Rückzahlung an den Lieferanten und „Correct Transfer" (Owner-Freigabe 04.12.2026)

Beide sind Arten DESSELBEN Kerns und Fernbefehls (`payments.change_method`, nur ADMIN). Es gibt keine zweite Korrekturarchitektur und keinen neuen Befehl; Registry 226 bleibt.

### 1. Storno einer Einkaufsretoure: eigene Rückzahlung

„Cancel return" → „Reversed" + „repaid" (`cancelPurchaseReturnInHouse`, auch `purchases.cancel_return` vom PC2):

- **Weg frei wählbar** (`repaymentMethod`: cash, bank, benefit). Vorausgewählt ist der ursprüngliche Erstattungsweg. Ohne Angabe (alter PC2) gilt ebenfalls der Erstattungsweg.
  - Ein Weg ohne echte Rückzahlung ist ein Widerspruch (`PURCHASE_RETURN_KIND_CONFLICT`).
  - Karte oder ein unbekannter Weg ⇒ `PURCHASE_RETURN_REPAYMENT_METHOD_INVALID`.
- **Buchung, getrennt nach Erstattung und Rückzahlung:**
  - Die Rückgabebuchung wird gegengebucht, AUSSER ihrem echten Geldeingang. Er bleibt wirksam, die Erstattung ist ja geflossen.
  - In derselben Transaktion stellt eine Zusatzzeile (Haben A/P, `side: repayment-liability`) die Lieferantenschuld wieder her (`reverseSource` mit `keepLive` + `extraEntries`, Summe geprüft).
  - Die Rückzahlung ist eine **eigene Buchung**: Quelle `PURCHASE_RETURN_REPAYMENT`, Kennung = `purchase_returns.refund_repaid_id` (UUID), Soll A/P, Haben Kasse/Bank/Benefit am Storno-Tag, mit Beleg.
  - Lager, VAT, Lieferantensaldo und Einkauf stehen wie vor der Rückgabe. Keine künstliche interne Umbuchung.
- **Daten:**
  - `purchase_returns.refund_repaid_method`, `refund_repaid_id` (neue Spalten, im Abgleich erlaubt).
  - `refund_method` bleibt der Weg der ursprünglichen Erstattung.
  - Das Protokoll trägt Weg, ursprünglichen Weg und Kennung.
- **Korrektur:** Art `purchase_return_repayment` (Kennung `refund_repaid_id`, ohne Fassungsspalte ⇒ PC2 `expectedMethod`).
  - Gegen- und Neubuchung am Tag der Rückzahlung, Stichtag/VAT-Sperre wie überall.
  - Die ursprüngliche Erstattung (`purchase_return_refund`) bleibt nach dem Storno gesperrt (`DOCUMENT_CANCELLED`).
- **Banking:**
  - Der Eingang bleibt (Erstattungsweg).
  - Die Rückzahlung ist ein eigener Ausgang über ihren Weg, mit „Change method".
- **Historische Stornos** (vor v0.8.124: ganze Rückgabebuchung gegengebucht, Spalten leer) werden unverändert gelesen: Weg = `refund_method`, ohne Knopf. Sie werden nicht umgebucht.

### 2. „Correct Transfer" (interne Umbuchung)

Art `bank_transfer`, eigener Ablauf im Kern (`correctBankTransfer`), Knopf in Banking an der Ausgangszeile der Umbuchung:

- **Felder:** `newFromMethod` = neues Von, `newMethod` = neues Nach (cash, bank, benefit), `expectedMethod` = gesehene Richtung (z. B. `CASH_TO_BANK`, am PC2 Pflicht).
- **Abgelehnt, ohne Wirkung:**

  | Fall | Code |
  |---|---|
  | Von = Nach | `TRANSFER_SAME_ACCOUNT` |
  | unverändert | `PAYMENT_METHOD_UNCHANGED` |
  | veraltet | `RECORD_CHANGED` |
  | Karte | `PAYMENT_METHOD_INVALID` |
  | Buchung nicht genau die zwei Zeilen | `PAYMENT_LEDGER_UNEXPECTED` |
  | Stichtag / gemeldetes Quartal | wie bei jeder Wegkorrektur |

- **Buchung:**
  - Die alte Buchung wird am Originaltag gegengebucht.
  - Dieselben zwei Zeilen werden am Originaltag mit den neuen Konten neu gebucht. Beide Konten in EINEM Schritt, kein Geld doppelt.
  - Kennung, Betrag, Datum und Notiz bleiben; nur `bank_transfers.direction` wechselt.
  - Eine eigene Transfernummer gibt es nicht; die Kennung ist die Identität.
- **Abgleich:** `bank_transfers` erlaubt nur insert/delete ⇒ die Zeile geht als insert (Upsert beim Empfänger).
- **Audit:** `field_name = 'direction'`, alte/neue Richtung, Betrag, Tag, Grund.

Beweise: `test/payment-method/payment-method-change.test.ts` (Abschnitt T) · `test/partner-items/supplier-return-cancel.test.ts` (Szene 12) · `test/e2e/payment-method-change.e2e.mjs` (Szenen P, Q, R).

## Erledigt in v0.8.124 (vorher offene Aufgaben)

1. **Zahlungsweg bei Storno einer Einkaufsretoure frei wählen und korrigieren.** Heute ist die Rückzahlung an den Lieferanten („Cancel return" → reversed) nur die Gegenbuchung der Rückgabebuchung am Storno-Tag, immer über den Weg der ursprünglichen Erstattung (`purchase_returns.refund_method`), ohne eigenen Datensatz. Ein anderer tatsächlicher Weg (z. B. per Bank erhalten, bar zurückgezahlt) ist nicht abbildbar; nach dem Storno lehnt „Change method" ab (`DOCUMENT_CANCELLED`). Behelf bis dahin: interne Umbuchung Kasse↔Bank am Storno-Tag. Lösung: eigene Rückzahlungsbuchung mit wählbarem und per „Change method" korrigierbarem Weg. **Erledigt v0.8.124** (oben §1).
2. **Korrektur interner Geldtransfers Cash ↔ Bank** (`bank_transfers`, Quelle `BANK_TRANSFER`): bewusst unverändert gelassen; Korrektur heute nur durch Gegen-Umbuchung. **Erledigt v0.8.124** („Correct Transfer“, oben §2).
