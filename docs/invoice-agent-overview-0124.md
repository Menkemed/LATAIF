# v0.8.124 — Rechnungsstatus-Anzeige, Rechnungsliste, Löschen, Agentenübersicht

Stand 04.12.2026. Basis v0.8.123 (main `390445a8`). Reine Anzeige- und Regeländerung:
- keine DB-Migration
- keine Änderung an Buchung, VAT-Logik oder NBR-Export
- keine produktiven Daten berührt

## 1. Rechnungsstatus — eine Anzeige

Der interne Status bleibt unverändert:

| Status | Bedeutung |
|---|---|
| `DRAFT` | Entwurf |
| `PARTIAL` | ausgestellt, nicht voll bezahlt; auch der Startstatus jeder ausgestellten Rechnung |
| `FINAL` | voll bezahlt |
| `CANCELLED` | storniert |
| `RETURNED` | retourniert |

VAT-Export, Buchung und `openCount` lesen weiter nur ihn.

Die Anzeige kommt aus **einer** Funktion: `src/core/invoices/invoice-display-status.ts`.

| Lage | Anzeige |
|---|---|
| keine Zahlung | **Unpaid** |
| teilweise bezahlt | **Partially Paid** |
| voll bezahlt | **Paid** |
| Entwurf | Draft (Detail bisher „Pending") |
| Retoure | Returned / Partially Returned |
| voll gutgeschrieben | Credited |
| storniert | Cancelled |

Genutzt von:
- Rechnungsliste
- Rechnungsdetail (Kopf und Feld „Status")
- Artikelansicht (Verkäufe)
- Mitarbeiteransicht (Sales)

Vorher zeigten Artikel und Mitarbeiter den rohen Status („Partially Paid" bzw. „partial") auch bei 0 BHD Zahlung, z. B. PINV-59.

## 2. PDF-Titel (Owner-Entscheidung)

`invoicePdfTitle` in `core/pdf/invoice-a5.ts`:

| Zahlung | Titel |
|---|---|
| keine Zahlung | UNPAID INVOICE |
| teilweise | ADVANCE PAYMENT INVOICE |
| voll | TAX INVOICE |

Sonderfälle unverändert:
- Entwurf → PROFORMA INVOICE.
- Storniert bzw. retourniert → TAX INVOICE.
- Storniert zusätzlich mit Stempel CANCELLED.

Der Titel folgt dem bezahlten Betrag, nicht dem internen Status.

## 3. Rechnungsliste

Filter: **All | Open | Draft | Unpaid | Partial | Paid | Returned | Cancelled**

Die Filter richten sich nach dem angezeigten Status:
- **All**: alles außer Stornierten.
- **Cancelled**: nur die Stornierten.
- **Open**: Unpaid + Partially Paid; genau die Zeilen mit „Pay"-Knopf, wie Dashboard „Add Payment".
- **Returned**: auch Teilretouren.
- Der Dashboard-Unterfilter `returns` bleibt.
- Alte Links `?filter=FINAL` zeigen „Paid".

Stornierte Rechnungen (Referenz PINV-2026-000058, 190 BHD):
- Remaining immer „—", nie rot.
- Der Rechnungsbetrag bleibt sichtbar.
- Die offene Anzahl im Untertitel zählte sie schon vorher nicht (`invoiceListExtrasFor` schließt CANCELLED aus).
- Die Liste hat keine weitere Summe.

## 4. Löschen

`deleteInvoice` (nur am Primary) löscht **nur einen Entwurf**:
- ohne Zahlung (`payments`)
- ohne Buchung (`ledger_entries` der Rechnung oder ihrer Zahlungen)
- ohne **jede** Belegverknüpfung (`INVOICE_DELETE_LINKS` in `invoiceStore.ts`, Abschluss 04.12.):
  - Agent: `agent_transfers`, `agent_transfer_collection`
  - Reparatur, Kommission
  - Retoure (nicht abgelehnt), Gutschrift (nicht storniert), Kundenerstattung
  - Auftragsanzahlung (`order_deposit_applications`)
  - Partnerbewegung, Goldverbindlichkeit, Einstandskorrektur
  - Bearbeitungsverlauf (`invoice_edits`)
  - nicht stornierte Ausgabe (Kartengebühr)

  Jede Prüfabfrage läuft im Test gegen das echte Schema; eine fehlende Tabelle würde den Test brechen, statt still durchzulassen.
- Auftrag und Angebot sperren nicht: Sie werden entkoppelt und sind danach wieder offen. Das Angebot geht wie beim Storno auf `sent` zurück; vorher blieb beim Löschen ein Verweis auf die gelöschte Rechnung stehen.

Alte PC2-Fernbefehle: Es gibt keinen. `invoices.delete` steht in `C3G_PRIMARY_ONLY` und nicht in `ALLOWED_MUTATIONS`. Ein PC2, auch v0.8.101, kann nicht fern löschen (Test).

Die bestehenden Sperren bleiben: Kommission, VAT-Quartal, Verrechnung, Storno, Retoure/Gutschrift.

Sonst gibt es die Ablehnung `INVOICE_DELETE_NOT_DRAFT`, ohne dass etwas geschrieben wird. Ausgestellte und stornierte Rechnungen bleiben; die Korrektur ist das Storno.

Der Knopf „Delete" erscheint nur bei Entwürfen.

Rechnungsnummern kommen aus dem Zähler `document_sequences` und werden nie wiederverwendet. Ein Test belegt das.

## 5. Agentenübersicht — eine Berechnung

### Ursache der 190

Fall: Lataif Babul Bahrain, TRF-2026-00030, PINV-2026-000059.

Die Kachel in Approvals und die KPIs im Agentendetail zählten als „Total Sold" den Abrechnungsbetrag `settlementAmount`. Bei „I collected" ist das Our Price + unser Mehrerlösanteil: 130 + 60 = 190, nicht der Verkaufspreis 250.

„Paid" nahm die **Kundenrechnung**, „Outstanding" = Sold − Paid. Die Abrechnungsart wurde ignoriert.

Ebenso falsch: Approval-Druck und -Excel (`approvalRowMoney`). Sie zeigten bei „I collected" die Kundenrechnung (250) als Forderung an den Agenten.

Das war ein Anzeigefehler, kein Buchungsfehler. Die Buchungen von PINV-59 wurden am 04.12. lesend geprüft: Forderung 250 beim Kunden, Agentenanteil 60 als Verbindlichkeit, Hauptbuch ausgeglichen. Sie bleiben unverändert.

### Jetzt

`src/core/agents/agent-overview.ts` → `agentOverview(transfers, invoiceOf)`. Rein, Primary = PC2 (Transfers mit Abrechnungsart und Anteil über `loadAgentTransfersFor` / `store.agents.get`).

| Zahl | Regel |
|---|---|
| Total Given | Our Price, ohne zurückgegebene/stornierte Transfers |
| Total Sold | tatsächlicher Verkaufspreis (`actualSalePrice`), ohne stornierte Rechnungen |
| Agent Receivable | „Agent collected" ohne Rechnung: Abrechnung − bezahlt (Verrechnungen eingeschlossen); mit Rechnung an den Agenten: offener Rechnungsbetrag |
| Agent Payable | offener Agentenanteil („I collected") |
| Agent Reclaim | zu viel ausgezahlter Anteil (eigene Zahl) |
| Customer Receivable | „I collected": offene Kundenrechnung; nur Information, gehört dem Kundenkonto |

Geldbewegungen werden getrennt geführt:

| Bewegung | Richtung |
|---|---|
| vom Agenten erhalten | Eingang, ohne Verrechnungen |
| mit Anteil verrechnet | kein Geldfluss |
| an den Agenten ausgezahlt | Ausgang |
| vom Agenten zurückgezahlt | Eingang |

Stornierte Rechnungen zählen nirgends. Stornierte bzw. ersetzte Anteilsbewegungen schließt `shareStateOf` aus (`reversed_at`). Agent Sale und Consignment bleiben getrennt; Consignment kommt hier nicht vor.

Genutzt von:
- Kachel in Approvals
- Agentendetail (KPIs und Zusammenfassung)
- Settlement Statement (`agentStatementFigures(transfers, invoiceOf)`; mit Rechnungsstand zählen auch Agent-collected-Rechnungen an den Agenten)
- Approval-Druck und -Excel (`approvalRowMoney`; Status „Sold (I collected)")

Die TransferTable zeigte „I collected" schon seit v0.8.121 richtig.

Analytics bleibt unverändert:
- Die Kommission kommt aus `commission_amount`.
- Agent-Settlement-Eingänge zählen nur ohne Rechnung.
- Es gibt keine Agentenforderung und keine Doppelzählung.

Referenz TRF-30 nach der Änderung:

| Zahl | Wert |
|---|---|
| Given | 130 |
| Sold | 250 |
| Agent Receivable | 0 |
| Agent Payable | 60 |
| Customer Receivable | 250 (Kundenkonto) |

## 6. Beweise

- `test/v0124/invoice-agent-overview.test.ts` (41/0): Status, PDF-Titel, Filter, Remaining, Referenzfall TRF-30, gemischter Agent mit Teilzahlung, Verrechnung, Rückforderung und Storno.
- Löschsperre (Entwurf mit Buchung bzw. Zahlung abgelehnt, leerer Entwurf gelöscht, Nummer nicht wiederverwendet): `test/hardening/post-0858-guards.test.ts`.
- Angepasst, weil ausgestellte Rechnungen nicht mehr gelöscht werden (jetzt: Ablehnung prüfen bzw. Storno statt Löschen):
  - bulk-metal
  - b1-offset
  - stock-lot-integrity
  - return-cancel-status
  - invoice-a5 (Titel nach Zahlung)
  - invoice-list-order (Pin)
- Löschsperre aller Verknüpfungen, Angebot entkoppelt, kein Fernbefehl: `test/hardening/post-0858-guards.test.ts` (65/0).
- E2E `invoice-list-order-pc2`: Filter über den eindeutigen Schlüssel `[data-invoice-filter="PAID"]` (ein Text „Paid“ träfe auch „Unpaid“/„Partially Paid“).
- Vorbestehende Baseline-Fehler (scheitern auch auf v0.8.123 / `fabfd6c3`, unverändert dokumentiert):
  - `opening-balances-bundle` N1
  - `initial-qty-correction` E3
  - zusätzlich festgestellt: `m6b3a/manifest-drift` „non-literal trackChange“ wegen `payment-method-change.ts` (seit v0.8.123)

## 7. Offene technische Aufgaben (Stand Veröffentlichung v0.8.124, 04.12.2026)

Drei Testfehler bestehen schon vor v0.8.124. Belegt ist das durch einen Lauf auf einer unveränderten Kopie von HEAD (`390445a8` bzw. `fabfd6c3`). Keiner davon ist ein Buchungsfehler, und keiner wurde durch Lockern der Prüfung „grün gemacht":

1. **`test/opening-balances/opening-balances-bundle.test.ts` N1:** „drei Buchungen und drei Auskünfte überall gleich (Freigabe, Recht, Anmeldung, Katalog, Rust)". Die Registry- und Rust-Liste ist nicht mehr konsistent mit dem Pin.
2. **`test/stock-correction/initial-qty-correction.test.ts` E3:** „der Fernbefehl ist freigegeben (am Ende der Liste) …". Der Pin auf die Position in der Freigabeliste ist veraltet.
3. **`test/m6b3a/manifest-drift.test.ts`:** „every trackChange with a non-literal table is a counted wrapper". Ursache ist `src/core/payments/payment-method-change.ts` (seit v0.8.123): Es meldet die Kopfzeile über `trackChange(table, …)` mit der Tabelle aus dem Adapter. Zu klären ist, ob die Datei als gezählter Hüllaufruf aufgenommen wird oder die Aufrufe literal werden.

**ERLEDIGT 06.12.2026** (lokal, nach `52bc8340`, nicht released). Kein Funktions- oder Sicherheitsfehler:

1. **N1, Ursache:** Die inhaltliche Prüfung war schon konsistent. Rot war nur der Positions-Pin `slice(-28, -22)` / `slice(-20, -17)`, den später angefügte Fernbefehle verschoben haben.
   - Korrektur: Blockprüfung statt Position. Jeder der sechs Namen steht genau einmal und zusammenhängend in der Rust-Liste, die drei Buchungen genauso in der Freigabe.
   - Die Prüfungen auf Freigabe, Recht, Anmeldung, Katalog und Rust bleiben.
   - Ergebnis: 77/0.
2. **E3, Ursache:** Der Pin `.at(-17)` war um eine Stelle verschoben.
   - Korrektur: Der Befehl muss genau einmal freigegeben sein, mit derselben Nachbarschaft wie in Rust (nach `customers.settle`, vor `opening_accounts.create`).
   - Unverändert geprüft: nur Owner (ADMIN ja, MANAGER nein), angemeldet, Rust-Konstante.
   - Ergebnis: 26/0.
3. **manifest-drift, Ursache:** `touchHeader(table, …)` meldete die Kopfzeile über eine frei wählbare Tabelle.
   - Korrektur: geschlossener Typ `HeaderTable` mit den 8 tatsächlich berührten Kopftabellen: purchases, expenses, invoices, repairs, orders, agent_transfers, precious_metals, debts.
   - Je Fall ein wörtliches `trackChange('<tabelle>', id, 'update')`, mit `never`-Prüfung für vollständige Abdeckung. Damit sieht die Drift-Prüfung jede Tabelle einzeln.
   - Keine Ausnahme für die Datei, keine Prüfung gelockert. Gegenprobe: eine nicht deklarierte Tabelle wird gemeldet (`only-in-src`).
   - Ergebnis: 1812/1812.

Nachbartests: payment-method-change 387/0, supplier-return-cancel 82/0, r6d final-gate 123/0, r6e credit-note-reversal 161/0, v0125 93/0. TS-Gate 0, `git diff --check` sauber.

Der vierte Fehler des Nachbarlaufs (75/79), `test/r6e/credit-note-reversal.test.ts`, war neu. Er kam von der Löschsperre: Die Gutschriften-Zählung ließ stornierte Gutschriften nicht aus. Das ist in `73bf044e` behoben, der Test steht auf 161/0.


### Nachtrag 07.12.2026 (v0.8.127: 208b8d93 + d833ef13, Version d. Build-Commit, Release Notes RELEASE_NOTES_v0.8.127.md)

4. **client-invoice-ui, REGISTRY-Pin:** Der Test erwartete 49 bekannte Befehle, tatsächlich sind es 50.
   - Ursache: v0.8.123 brachte `payments.change_method` (über financial-commands). Alle anderen Registry-Pins (c3g, c4, commercial-revision, customer-remote-write, financial-actions) wurden damals um 1 erhöht, dieser nicht.
   - Korrektur: 50 = 1 Probe + 20 Reads + 29 Mutationen. Zusätzlich wird ausdrücklich geprüft, dass `bridge.probe`, `payments.change_method` und `invoices.correct_final_date` registriert sind. Lese-Zahl 20 und die Prüfung „Formular-Name auf der Zulassungsliste" bleiben unverändert.
   - Ergebnis: 17/0.

Artikeldetails: Rechnung, Einkauf, Order und jetzt auch Offer (Angebotsansicht und Dialog „New Offer") nutzen die gemeinsame Komponente `LineProductDetails` (Foto, alle Specs ungekürzt, Description nach der `extraDescription`-Regel). E2E invoice-line-description 157/0 Primary+PC2.
