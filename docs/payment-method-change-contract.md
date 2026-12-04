# Change payment method — Vertrag (v0.8.123, Owner-Freigaben 03.12. und 04.12.2026)

Kanonische Beschreibung der Korrektur des Zahlungswegs einer bereits gebuchten Zahlung. Code: `src/core/payments/payment-method-change.ts` (EIN Kern + je Art ein Adapter), `src/core/payments/payment-method-house.ts` (Primary), `src/core/bridge/payment-method-commands.ts` (PC2), UI `src/components/payments/ChangePaymentMethod.tsx`.

## Umfang (17 Arten)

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

Banking ist die gemeinsame Maske für die meisten Arten, am Primary und am PC2 (über `store.banking.get`). Eine Zeile trägt `change` nur, wenn sie eine korrigierbare Geldzahlung ist.

## Regeln (für alle Arten gleich)

- Kennung, Nummer, Betrag und Zahltag der Zahlung bleiben gleich.
- Die alte Buchung wird am ORIGINALTAG gegengebucht (`reverseSource` mit `mirrorOriginalDates`). Danach werden dieselben Zeilen am selben Tag neu gebucht, nur das Geldkonto ist getauscht (cash→CASH, bank→BANK, benefit→BENEFIT, card→CARD_CLEARING). Gegenparteien, Splits und Metadaten bleiben erhalten. Bestehende Buchungszeilen werden nie geändert.
- Buchungen mit mehreren Geldzeilen (Altgold mit Teilzahlungen) tauschen genau die eine Zeile der Zahlung, erkannt an Konto, Betrag, `meta.kind` und `meta.method`.
- Der Grund ist Pflicht (höchstens 500 Zeichen). Er steht im Audit (`audit_log`, `field_name = 'payment_method'`, alter/neuer Weg, Grund, Art). Beim Einkauf zusätzlich `purchase_edits` mit `kinds = 'PAYMENT_METHOD'`.
- Fassung:
  - Arten mit Fassungsspalte (Einkauf, Ausgabe, Rechnung, Reparatur, Auftrag, Agentenabrechnung, Agentenanteil, Metall, Darlehen, Darlehensrückzahlung, Altgold `version`) verlangen am PC2 `expectedRevision`.
  - Arten ohne Fassungsspalte (Partner, Partner-Artikel, Steuer, Kunden-/Lieferantenerstattung, Lieferantenvorauszahlung) verlangen am PC2 `expectedMethod`, also den Weg, den die Maske gesehen hat.
  - Veraltet ⇒ `RECORD_CHANGED`. Ein wiederholter Auftrag liefert das eingefrorene Ergebnis, nichts wird doppelt gebucht.
- Sperren: Buchungsstichtag (`CORRECTION_BEFORE_OPENING_CUTOFF`) und gemeldete oder bezahlte VAT-Quartale (`VAT_PERIOD_FILED`). Geprüft werden die Tage der Buchungen und der alten Kartengebühr.
- Bankabgleich: LATAIF hat keinen Bankabgleich. Sollte er kommen, muss er hier eine Sperre bekommen.
- Recht: nur ADMIN (`owner()` / `perm.isOwner`). MANAGER ist ausgeschlossen.
- Sync, nach `sync-business-schema.json`:
  - Tabellen, die nur `insert` erlauben (`expense_payments`, `debt_payments`, `metal_payments`, `agent_settlement_payments`), melden die geänderte Zeile als `insert` (beim Empfänger ein Upsert).
  - Tabellen außerhalb des Vertrags (`tax_payments`, `agent_share_movements`, `item_partner_movements`, Erstattungen, Altgold) melden keine Zeile, wie beim Erfassen. Abgeglichen wird die Buchung.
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
  - der automatische Einkauf einer Kommission (`PAYMENT_CONSIGNMENT`);
  - Kartengebühren selbst (`PAYMENT_CARD_FEE`);
  - abgerechnete Reparaturen, übertragene Anzahlungen und eine schon in Rechnung gestellte Agentenabrechnung (`PAYMENT_ON_INVOICE`).
- Eine Zahlung ohne lebende Buchung gibt `PAYMENT_NO_LEDGER`. Eine unerwartete Buchungsform gibt `PAYMENT_LEDGER_UNEXPECTED`.
- Bewusst nicht enthalten:
  - Interne Umbuchung Kasse↔Bank (`BANK_TRANSFER`): Sie ist selbst eine Wegbuchung.
  - Kommissionsauszahlung: synthetische Kennungen ohne eigene Zeile.
  - Rückzahlungen aus Storno eines Auftrags, aus Verkaufsrückgabe und aus Einkaufsrückgabe: offen zur Owner-Entscheidung.

## Bestehende Wege (kein Umgehen)

- `invoiceStore.updatePayment` und `invoices.update_payment`: Ein Wegwechsel braucht einen Grund und läuft nie zusammen mit Betrag, Datum oder Notiz (`PAYMENT_METHOD_CHANGE_ALONE`). Ein alter PC2 ohne Grund bekommt `PAYMENT_METHOD_REASON_REQUIRED`.
- Reparatur „Save" (`updateRepair`, auch `repairs.update` vom PC2 und vom alten PC2):
  - Eine GEBUCHTE Kundenzahlung wechselt Weg oder Kartenart nicht mehr ⇒ `REPAIR_PAYMENT_METHOD_VIA_CHANGE_METHOD`, nichts wird geändert.
  - Die erste Erfassung und das Entfernen („None") bleiben wie bisher.
  - In der Maske sind die anderen Wege gesperrt (`data-repair-paid-from-locked`).
- Darlehen „Edit" (`updateDebtInHouse`, auch `debts.update`): Das Konto eines gebuchten Darlehens wechselt nicht mehr ⇒ `DEBT_METHOD_VIA_CHANGE_METHOD`. Betrag, Gegenpartei und Fälligkeit bleiben wie bisher. Ein Altdarlehen ohne Buchung bleibt frei.
- Bekannt, belassen: Das volle „Edit" eines Altgoldhandels darf weiter Wege ändern (Gegenbuchung heute, Neubuchung am Handelstag). Das ist eine Folgeaufgabe.

## Fernbefehl

```
payments.change_method  {kind, paymentId, newMethod: cash|bank|benefit|card, cardBrand?: normal|amex|debit, reason, expectedRevision?, expectedMethod?}
```

Registry 226 (Buchungen 138), unverändert seit dem ersten v0.8.123-Stand. Rust führt nur den Namen, ohne Änderung.

Beweise:
- `test/payment-method/payment-method-change.test.ts` (alle 17 Arten, Sync-Vertrag, PC2-Pflichtfelder, Wächter)
- `test/e2e/payment-method-change.e2e.mjs` (Primary + PC2, Sync-Beleg, Banking, Analytics, Reparatur-Sperre)

Der Referenzfall PUR-50 ist nur mit Testdaten nachgestellt. Der Produktionsfall bleibt unberührt.
