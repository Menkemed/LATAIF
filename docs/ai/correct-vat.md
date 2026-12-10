# Correct VAT + Steuerwahl bei „Create Invoice" (Owner-Freigabe 10.12.2026)

Branch `feature/correct-vat` ab `d9831309` (Produktion/Latest v0.8.131). Nicht veröffentlicht.

## 1 Create Invoice aus Approval / Agent-Transfer

- Die Steuerart wird **je Rechnungszeile von Hand gewählt**: `ZERO`, `MARGIN` oder `VAT_10`. Keine Vorauswahl,
  keine Übernahme vom Artikel (`products.tax_scheme` wird dafür nicht mehr gelesen).
- Einzel- und Sammelrechnung (TransferTable, TransferDetail; Komponente `TransferTaxSchemeFields`, „All lines" bei
  mehreren Zeilen). Der Knopf bleibt gesperrt, bis jede Zeile gewählt ist.
- Zentral erzwungen: `transfer-house.ts` (`assertTransferTaxSchemes`) und `agentStore.chosenTransferScheme` →
  `TAX_SCHEME_REQUIRED` / `TAX_SCHEME_UNKNOWN_TRANSFER`; nichts geschrieben. Fernrumpf `taxScheme` bzw. `taxSchemes`
  (strikt geprüft in `lifecycle-commands.ts`). Steuerberechnung wie bei der normalen Rechnung (vatEngine).

## 2 Correct VAT (`invoices.correct_vat`)

- Eigene Handlung auf der Rechnungsseite („Correct VAT"), Muster wie „Correct final invoice date" /
  „Change payment method". Nur ADMIN, Grund Pflicht (≥ 3 Zeichen), Fassung (`expectedRevision`) Pflicht.
- Je Zeile, auch gemischte Rechnungen. Erlaubt für PARTIAL (unbezahlt/teilbezahlt) und FINAL (voll bezahlt).
- Gesperrt (Nein, nichts geschrieben): storniert / Entwurf, Rückgabe (≠ REJECTED), Gutschrift (≠ CANCELLED),
  fremde Konten an der Rechnungsbuchung (Edit-Gutschrift), Agentenanteil bereits ausgezahlt/verrechnet
  (`AGENT_SHARE_SETTLED`), Buchungsstichtag (`CORRECTION_BEFORE_OPENING_CUTOFF`), gemeldetes VAT-Quartal
  (`VAT_PERIOD_FILED`, auch für das Quartal der Endrechnung), Bulk-Zeilen, **keine tatsächliche Änderung**
  (`VAT_CORRECTION_UNCHANGED` — keine Buchung, keine Historie, kein Changelog).
- Unverändert: Brutto, Forderung, Zahlungen und Zahlwege, Nummer, Datum, Bestand, Einstand, Consignor-Betrag.
- Neu berechnet (nur über die bestehenden Funktionen): VAT (`calculateStandardVAT` bzw. `marginVatOfLine`,
  negative Marge → 0, ZERO → 0), Netto, Gewinn (Kopf wie `createDirectInvoice`), offener Agentenanteil
  (bestehender Abgleich `scheduleAgentShareReconcile`).
- Hauptbuch: `reverseSource('INVOICE', …)` + `postInvoiceIssued` (Gegen- und Neubuchung). Keine Gut-/Lastschrift.
  Der Druck zeigt die berichtigte Aufteilung mit gleicher Nummer und gleichem Datum, ohne Vermerk.
- Historie: `invoice_edits` (kind `VAT`, alte/neue Steuerart, VAT, Brutto je Zeile, Grund, Benutzer, Zeit) +
  `audit_log` (`field_name = tax_scheme`). VAT-Export und Periodensperren unverändert.
- Eine Transaktion (`runOnPrimary`), voller Rollback bei Fehler.

## 3 Primary und PC2

- Eine Domänenfunktion `correctInvoiceVatInHouse` (`src/core/invoices/vat-correction.ts`); PC2 über den
  bestehenden Fernbefehl (`invoice-lifecycle-commands.ts`, `ALLOWED_MUTATIONS`, `OPERATION_PERMISSIONS` owner,
  Rust `REMOTE_OPS` + `OP_INVOICES_CORRECT_VAT`). Rechte, Prüfungen und Sperren nur am Primary.
- Idempotenz/Fassung/Sync-Schutz unverändert (Command-Ledger, Revision).
- **PC2 muss vor der Nutzung auf die neue Version.** Ein alter PC2 schickt bei „Create Invoice" keine Steuerart →
  der neue Primary lehnt mit `TAX_SCHEME_REQUIRED` ab (nichts geschrieben); „Correct VAT" kennt er nicht.
- Mobile: keine neue Funktion.

## 4 Tests

- `test/correct-vat/correct-vat.test.ts` (alle 6 Wechsel, gemischt, unbezahlt/teil/voll, Hauptbuch, Gewinn,
  Agentenanteil, Rechte, alle Sperren, Rollback, Idempotenz, PC2-Befehl).
- `test/r5d/transfer-parity.test.ts` Abschnitt TAX (Pflicht ohne Wahl am Primary und fern, Sammelrechnung,
  gewählte Art gilt). Ältere Nachbartests wandeln über `test/_transfer-tax-scheme.ts` mit der Steuerart des Artikels.
- Zwei-App-E2E `test/e2e/correct-vat.e2e.mjs` (Create Invoice gesperrt ohne Wahl, PC2 VAT 10 % / Primary Zero,
  Correct VAT am PC2 an voll bezahlter Endrechnung, gemischt am Primary, Rückgabe → Nein). Ältere E2E wählen die
  Steuerart über `test/e2e/_e2e-tax-scheme.mjs`.

## 5 Offen

- G1/G2 bleiben zurückgestellt. Keine weiteren Änderungen am VAT-Export.
