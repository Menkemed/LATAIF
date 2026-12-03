# Change payment method — Vertrag (v0.8.123, Owner-Freigabe 03.12.2026)

Kanonische Beschreibung der Korrektur des Zahlungswegs einer bereits gebuchten Zahlung. Code: `src/core/payments/payment-method-change.ts` (Kern + Adapter), `src/core/payments/payment-method-house.ts` (Primary), `src/core/bridge/payment-method-commands.ts` (PC2), UI `src/components/payments/ChangePaymentMethod.tsx`.

## Umfang

| Art (`kind`) | Zeile | Quelle im Hauptbuch | Wege | Maske |
|---|---|---|---|---|
| `purchase` | `purchase_payments` | `PURCHASE_PAYMENT` | cash, bank, benefit | PurchaseDetail → Payments |
| `expense` | `expense_payments` | `EXPENSE_PAYMENT` | cash, bank, benefit | Expenses → Edit Expense → Payments |
| `invoice` | `payments` | `PAYMENT` | cash, bank, benefit, card (normal/amex/debit) | InvoiceDetail → Manage payments |
| `repair` | Spalten an `repairs` (`customer_payment_ledger_id`) | `REPAIR_PAYMENT` | cash, bank, benefit, card | RepairDetail → Customer paid with |
| `order` | `order_payments` | `ORDER_PAYMENT` | cash, bank, benefit, card | OrderDetail → Payments |

Alle anderen Zahlungsarten bleiben zurückgestellt (Partner, Agentenanteil, Lieferantenrückgabe, Altgold, Settle Balance …).

## Regeln

- Kennung, Betrag und Zahltag der Zahlung bleiben gleich. Es gibt keine Zahlungsnummern, die Kennung und der Verweis bleiben.
- Die alte Buchung wird am ORIGINALTAG gegengebucht (`reverseSource` mit `mirrorOriginalDates`). Danach werden dieselben Zeilen am selben Tag neu gebucht, nur das Geldkonto ist getauscht (cash→CASH, bank→BANK, benefit→BENEFIT, card→CARD_CLEARING). Gegenparteien, Splits (z. B. Überzahlung → CUSTOMER_CREDIT) und Metadaten bleiben erhalten. Bestehende Buchungszeilen werden nie geändert.
- Der Grund ist Pflicht (höchstens 500 Zeichen). Er steht im Audit (`audit_log`, `field_name = 'payment_method'`, alter/neuer Weg, Grund). Beim Einkauf zusätzlich `purchase_edits` mit `kinds = 'PAYMENT_METHOD'`.
- Fassung: `expectedRevision` des Belegs (Rechnung, Einkauf, Ausgabe, Reparatur, Auftrag). Eine veraltete Fassung gibt `RECORD_CHANGED`. Am PC2 ist die Fassung Pflicht. Ein wiederholter Auftrag liefert das eingefrorene Ergebnis, nichts wird doppelt gebucht.
- Sperren: Buchungsstichtag (`CORRECTION_BEFORE_OPENING_CUTOFF`) und gemeldete oder bezahlte VAT-Quartale (`VAT_PERIOD_FILED`). Geprüft werden die Tage der Buchungen und der alten Kartengebühr.
- Bankabgleich: LATAIF hat keinen Bankabgleich, es gibt keine abgeglichenen Bankbuchungen. Sollte er kommen, muss er hier eine Sperre bekommen.
- Recht: nur ADMIN (`owner()` / `perm.isOwner`, „Owner und Admin" = kanonische Rolle ADMIN). MANAGER ist ausgeschlossen.
- Sync: Alle Zeilen gehen mit der vollen Zeile in das Änderungsprotokoll. `expense_payments` darf laut `sync-business-schema.json` nur `insert`/`delete`, deshalb wird die geänderte Zeile als `insert` gemeldet (beim Empfänger ein Upsert). Ein `update` würde der Server samt dem ganzen Push abweisen. Das hat die E2E gefunden, der Unit-Test prüft es jetzt.
- Alles läuft in EINER Transaktion: Hauptbuch, Gebühr, Agentenanteil, Zeile, Audit und Sync-Protokoll. Ein Fehler nimmt alles zurück.

## Kartengebühren

- Die Sätze sind die bestehenden: normal und Amex mit eingebautem Rückfall, Debit nur mit gespeichertem Satz. Ohne Debit-Satz kommt `CARD_FEE_NOT_CONFIGURED`.
- Weg weg von der Karte, oder Kartenart gewechselt: Die alte `CardFees`-Ausgabe wird `CANCELLED`. Ihre Buchung wird am Originaltag gegengebucht.
- Weg zur Karte: Eine neue Gebühr wird mit `created_at` der Zahlung (Banking-Netting) am Zahltag gebucht. Pro Zahlung gibt es höchstens eine aktive Gebühr. Mehrere aktive Gebühren geben `CARD_FEE_AMBIGUOUS`.
- Eine schon (teilweise) erstattete Gebühr einer Rechnung (Retoure, `CardFeesRefund`) gibt `CARD_FEE_REFUNDED`.
- „I collected from customer" mit Deduct Card Fees: Der Agentenanteil wird neu gerechnet (`reconcileAgentShare`, Differenzbuchung am Zahltag). Ein schon bezahlter Anteil wird nicht blockiert. Er wird zur Rückforderung oder bleibt offen, wie bei der bestehenden Regel.

## Ausgeschlossen (kein Geld)

- Guthaben (`credit`), Verrechnungen (`debt_offset`, `purchase_offset`, `partner_offset`, `offset`) und Anrechnungen einer Anzahlung (`order_deposit`) geben `PAYMENT_NOT_MONEY`.
- Ebenso ausgeschlossen:
  - eine stornierte Zahlung (`PAYMENT_VOIDED`) und ein stornierter Beleg (`DOCUMENT_CANCELLED`);
  - der automatische Einkauf einer Kommission (`PAYMENT_CONSIGNMENT`);
  - eine Kartengebühr selbst (`PAYMENT_CARD_FEE`);
  - eine abgerechnete Reparatur und eine (teilweise) übertragene Anzahlung (`PAYMENT_ON_INVOICE`).
- Eine Zahlung ohne lebende Buchung gibt `PAYMENT_NO_LEDGER`. Eine Buchung, die nicht genau eine Zeile mit dem alten Geldkonto zeigt, gibt `PAYMENT_LEDGER_UNEXPECTED`.

## Bestehende Wege

- `invoiceStore.updatePayment` (auch `invoices.update_payment` vom PC2) folgt für einen Wegwechsel derselben Regel. Es braucht einen Grund (`reason`) und läuft nie zusammen mit Betrag, Datum oder Notiz (`PAYMENT_METHOD_CHANGE_ALONE`). Ein alter PC2 (v0.8.101), der nur den Weg schickt, bekommt `PAYMENT_METHOD_REASON_REQUIRED`, und nichts ändert sich.
- Edit Payment Date bleibt unverändert.
- Das Reparaturformular (Feld „Customer paid with" im Bearbeiten) bleibt der alte Weg: Er bucht heute neu. Nach „Change method" sind Formularfeld und gebuchter Weg gleich, ein späteres Speichern bucht nichts nach.

## Fernbefehl

```
payments.change_method  {kind, paymentId, newMethod: cash|bank|benefit|card, cardBrand?: normal|amex|debit, reason, expectedRevision?}
```

Registry 225 → 226 (Buchungen 137 → 138). Beweise: `test/payment-method/payment-method-change.test.ts` und `test/e2e/payment-method-change.e2e.mjs` (Primary + PC2, Sync-Beleg). Der Referenzfall PUR-50 ist nur mit Testdaten nachgestellt, der Produktionsfall bleibt unberührt.
