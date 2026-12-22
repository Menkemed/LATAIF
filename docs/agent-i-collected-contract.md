# Agent Sale — „I collected from customer" (v0.8.121, Owner-Freigabe 03.12.2026)

Kanonische Beschreibung. Code: `src/core/agents/agent-share.ts` (Kern), `agent-share-house.ts` (Hausfolgen Primary/PC2),
`src/core/bridge/agent-share-commands.ts` (Fernbefehle), UI `src/components/agents/AgentSharePanel.tsx`,
`AgentCollectionFields.tsx`, Statement `src/core/pdf/agent-settlement-statement.ts`.
Beweise: `test/agent-share/i-collected.test.ts` (Verhalten, 201 Prüfungen), `test/e2e/agent-i-collected.e2e.mjs` (Primary + PC2).

## 1. Abgrenzung

- **Agent collected** (bisher, Standard): unverändert. Rechnung an den Agenten über die Abrechnung (Our Price + Anteil),
  keine VAT-/Kartengebühr-Abzüge, gleicher Rumpf von `transfers.convert_to_invoice` wie bisher.
- **I collected from customer** (neu): WIR kassieren beim Endkunden. Normale Kundenrechnung an den Endkunden über den
  vollen Verkaufspreis, bestehende VAT- und Zahlungslogik, keine Agentenangaben auf der Rechnung.
- Consignment ist nicht betroffen. Split- und Full-Regeln bleiben, wie sie sind.

## 2. Ablauf bei Create Invoice (I collected)

1. Auswahl „I collected from customer" im Fenster „Create Invoice". Der Endkunde ist Pflicht: nicht der Agent selbst, keine
   automatische Kundenanlage. Sammelrechnungen sind gesperrt (`I_COLLECTED_NOT_COMBINED`).
2. Die bisherige Verkaufsforderung am Agenten (`AGENT_TRANSFER_SOLD`, z. B. 190) wird in derselben Transaktion
   rückgebucht. Die Kundenrechnung bucht Umsatz, VAT und Wareneinsatz. So entsteht kein doppelter Umsatz oder Wareneinsatz.
3. Gesperrt, wenn beim Agenten schon Abrechnungszahlungen gebucht sind (`I_COLLECTED_AGENT_PAID`). Bereits erhaltenes
   Agentengeld wird nie ungeprüft zur Endkundenzahlung: nichts wird übernommen oder geändert. „Agent collected" bleibt
   möglich (die Zahlung zieht wie bisher in die Agentenrechnung). Umgekehrt nimmt ein „I collected"-Transfer keine
   Agentenabrechnungszahlung (`transfers.mark_settled`) an.
4. Atomar: Rechnung, Transfer, Abrechnungszeile, Agentenanteil und Hauptbuch laufen in EINER Transaktion. Scheitert der
   Abgleich, wird alles verworfen (rollback-only).

## 3. Agentenanteil

```
Split:  Überschuss = Rechnungsbrutto (nach Gutschriften) − Our Price      (≤ 0 → 0)
        Basis      = Überschuss − (Deduct VAT ? Rechnungs-VAT : 0) − (Deduct card fees ? Kartengebühren : 0), ≥ 0
        Anteil     = Basis × (100 − Shop-%) / 100
Full:   kein Agentenanteil (bestehende Regel)
```

- Our Price (`agent_price`) ist die Grundlage des Anteils. Der tatsächliche Einkaufspreis wirkt nur auf den Wareneinsatz.
- Rechnungs-VAT = Summe der Zeilen-VAT abzüglich der VAT aktiver Gutschriften. Kartengebühren = die gebuchten
  CardFees-Ausgaben der Rechnung (Normal 2,2 %, Amex 2,5 %, gemischte Zahlungen je Zahlung). Keine neue VAT auf die Provision.
- **Owner-bestätigt 03.12.2026:** Bei Margin-Rechnungen ist die Rechnungs-VAT die VAT auf die GESAMTE Marge (Verkauf −
  Einkauf), nicht nur auf den Überschuss über Our Price. „Deduct VAT" zieht die tatsächliche Rechnungs-VAT ab (Spezifikation
  Punkt 3). Liegt Our Price über dem Einkauf, ist der Abzug größer als die VAT-Last auf den Überschuss allein.
- Die Abzüge sind zwei Checkboxen, beide standardmäßig aus und nur für I collected wirksam. Sie lassen sich wählen bei
  New Transfer, Sold, Create Invoice und danach im Panel des Transfers („Save deductions" → Neuberechnung).
- Buchung (Quelle `AGENT_SHARE`): DEBIT `AGENT_COMMISSION` (Aufwand) / CREDIT `COMMISSION_PAYABLE_AGENT` (Verbindlichkeit).
  Die Schuld entsteht bei Rechnungserstellung, unabhängig von Kundenzahlungen.
- Neuberechnung nach jeder relevanten Änderung (Rechnungskorrektur, Zahlung/Kartengebühr, Gutschrift/Retoure,
  Abzugsänderung). Gebucht wird nur die Differenz als neue SHARE-Bewegung, nie eine Änderung alter Zeilen. Bestehende
  Abrechnungen werden nicht rückwirkend verändert.

## 4. Agentenkonto und Zahlungen

- Tabellen nur am Primary (nicht im Sync-Vertrag): `agent_transfer_collection` (Art + Abzüge je Transfer),
  `agent_share_movements` (SHARE, PAYMENT, REPAYMENT, OFFSET; Storno über `reversed_at`/`reverse_reason`). PC2 liest
  beide über `store.agents.get`.
- **Pay agent share:** Voll- oder Teilzahlung, Datum (nicht in der Zukunft, nicht vor dem Buchungsstichtag), Zahlweg Cash,
  Bank oder Benefit. Eine Überzahlung über den offenen Anteil wird abgewiesen.
- **Rückforderung:** Sinkt der Anteil unter das Ausgezahlte (z. B. durch eine Retoure), zeigt das Panel „Reclaim".
  Vollständig abschließbar über jede Mischung aus:
  - „Record repayment by agent": tatsächliche Rückzahlung über Cash, Bank oder Benefit, auch in Teilbeträgen;
  - „Offset against agent share" (`offset_reclaim`, ab 03.12.): manuelle Verrechnung mit dem OFFENEN Agentenanteil eines
    anderen „I collected"-Transfers desselben Agenten. Zwei verbundene Zeilen (Rückzahlung `offset` am Rückforderungs-Transfer,
    Auszahlung `offset` am Ziel). Hauptbuch: COMMISSION_PAYABLE_AGENT Soll (Ziel) an Haben (Rückforderung), Quelle
    AGENT_SHARE, ohne Geldkonto; der Agentensaldo bleibt gleich. Storno einer Seite storniert beide.
  Mehr als die Rückforderung bzw. mehr als der offene Zielanteil wird abgewiesen.
- **Verrechnung:** nur manuell, nie automatisch. Gegen eine offene Agent-collected-Forderung desselben Agenten (verkauft,
  ohne Rechnung). Ein Verrechnungsziel ist gegen Convert, Delete und Cancel geschützt.
- **Storno** einer Zahlung, Rückzahlung oder Verrechnung nur mit Grund. Der Anteil selbst folgt der Rechnung und ist nicht
  von Hand stornierbar.
- Agentenseite: Forderungen (Agent collected) und Verbindlichkeiten bzw. Rückforderungen (I collected) getrennt, dazu ein
  druckbares **Settlement Statement**.

## 5. Korrekturen und Undo

- Undo Convert nur innerhalb der bestehenden Rechnungssperren und nur ohne Agentenauszahlungen oder Verrechnungen. Danach
  ist der Transfer wieder „Agent collected sold" mit der ursprünglichen Forderung.
- Die VAT-Sperre, der Buchungsstichtag und die Audit-Historie (`audit_log`) gelten unverändert. In der VAT-Meldung steht
  nur eine FINAL-Rechnung (voll bezahlt). Undo Convert verlangt eine Rechnung ohne Zahlung, trifft also nie eine gemeldete
  Rechnung; der Storno prüft die Sperre zusätzlich (`invoice-reversal.ts` → `assertInvoiceNotInClosedVatQuarter`).
  Eine Neuberechnung des Anteils ändert nur Aufwand und Verbindlichkeit, nie die gemeldeten VAT-Daten.

## 6. Primary und PC2

- Neue Fernbefehle (Rust `REMOTE_OPS`, Registry 137 Buchungen / 225 Rust):
  `transfers.set_collection` (Abzüge am Transfer) und `agents.share_movement` (pay, repay, offset, offset_reclaim, reverse).
  Beide laufen über einen dauerhaften Befehlsnachweis, eine Wiederholung derselben Kennung bucht nichts doppelt.
- Bestehende Befehle mit optionalen Feldern: `transfers.create` / `transfers.mark_sold` (`deductVat`, `deductCardFees`,
  `collectionPlan`), `transfers.set_collection` (dazu `collectionPlan`, auch `null`),
  `transfers.convert_to_invoice` (`collection: 'CUSTOMER'` + Abzüge, nur zusammen erlaubt).
- **Vormerkung der Abrechnungsart** (Finalisierung 03.12.2026): Spalte `agent_transfer_collection.planned_mode`
  (`AGENT` | `CUSTOMER` | NULL, additiv per ALTER; bestehende Transfers NULL = wie bisher). Unabhängig von den Abzügen.
  Wählbar bei „New Transfer", „Sold" und im Panel des Transfers („Who will collect from the buyer? (planned)": Not set /
  Agent collected / I collected from customer), am Primary und am aktuellen PC2; änderbar bis „Create Invoice"
  (danach `TRANSFER_ALREADY_INVOICED`), jede Änderung mit Audit (`collection_plan`) und neuer Fassung. „Create Invoice"
  ist mit der Vormerkung vorbelegt (änderbar). Eine „I collected"-Rechnung setzt die Vormerkung auf CUSTOMER; Undo Convert
  lässt sie stehen.
- **Für „I collected" vorgemerkt** heißt: `planned_mode = CUSTOMER` — oder ohne Vormerkung Abzüge gewählt. Eine
  Vormerkung „Agent collected" gewinnt gegen die Abzüge.
- **Alter PC2:** schickt keine dieser Felder. Ein nicht vorgemerkter Transfer ohne Abzüge bleibt „Agent collected" wie
  bisher. Ein für „I collected" vorgemerkter Transfer ist am Primary geschützt — auch ohne Abzüge:
  - Convert- oder Sammelrechnungs-Rumpf OHNE ausdrückliche Wahl: Nein (`TRANSFER_COLLECTION_CHOICE_REQUIRED`);
  - Agentenabrechnung (`transfers.mark_settled`, auch am Primary selbst): Nein (`I_COLLECTED_PLANNED`);
  jeweils nichts geändert. Ein aktueller PC2 schickt in diesem Fall `collection: 'AGENT'` (bewusst gewählt); ohne
  Vormerkung und Abzüge bleibt sein Rumpf exakt wie bisher. Soll der Agent doch kassieren: Vormerkung im Panel auf
  „Agent collected" stellen — dann rechnet auch der alte PC2 wie bisher ab.

## 7. Referenzfall TRF-2026-00030

Cost 130, Our Price 130, Verkauf 250, Split 50/50 → Kundenrechnung 250, Margin-VAT 10,909, Anteil ohne Abzüge 60,
Wareneinsatz 130 einmal, Forderung 190 rückgebucht (Test `i-collected.test.ts`, E2E Szene A).
**PINV-2026-000058 bleibt produktiv unverändert**, bis die Installation und eine gesonderte Owner-Freigabe vorliegen.

## 8. Verkaufstag, Rechnungsdatum und „Correct sale date" (v0.8.122)

Anlass: PINV-2026-000059 (TRF-2026-00030) trug den 03.12.2026, weil „Sold" und „Create Invoice" immer den Zeitpunkt des
Klicks nahmen; verkauft hatte der Agent am 26.11.2026. Die Nummer soll bleiben.

- **Sold**: Feld SALE DATE (vorbelegt heute). Ein anderer Tag geht als `soldDate` (JJJJ-MM-TT) mit `transfers.mark_sold`;
  nicht in der Zukunft, nicht vor dem Übergabetag, nicht vor dem Buchungsstichtag, nicht in einem gemeldeten Quartal.
  Ohne Feld (alter PC2) wie bisher heute.
- **Create Invoice** (Einzelrechnung): Feld INVOICE DATE, vorbelegt mit dem Verkaufstag. Ein anderer Tag als heute geht als
  `invoiceDate` mit `transfers.convert_to_invoice`; nicht vor dem Verkaufstag, sonst dieselben Grenzen. Der Agentenanteil
  („I collected") wird am Rechnungstag gebucht. Ohne Feld (alter PC2) wie bisher heute. Sammelrechnung: §8a.
- **Correct sale date** (Detailseite, nur am Primary, kein Fernbefehl): für einen verkauften Transfer ohne Zahlungen. Mit
  Rechnung nur, wenn sie EINEN Transfer trägt, unbezahlt ist und keine Retoure/Gutschrift hat. Grund Pflicht.
  Periodengerecht — Gegenbuchung jedes Originals an seinem Tag, Neubuchung am neuen Tag:
  - ohne Rechnung: die Verkaufsforderung (AGENT_TRANSFER_SOLD);
  - mit Rechnung: Rechnungsdatum (Fälligkeit um dieselben Tage verschoben), Rechnungsbuchung (INVOICE) und der
    Agentenanteil (die alte SHARE-Bewegung wird als „storniert" markiert, dieselbe Summe steht neu am neuen Tag;
    `shareStateOf` zählt stornierte SHARE-Bewegungen nicht).
  Nummer, Beträge, VAT und Wareneinsatz bleiben; Protokoll an Transfer und Rechnung. Gesperrt: Anteil schon
  ausgezahlt/verrechnet, aktive Verrechnung, Abrechnungszahlung, bezahlte Rechnung, Zukunft (Sammelrechnung: §8a), vor der
  Übergabe, vor dem Stichtag, gemeldetes Quartal. Neue Hauptbuchzeilen gehen wie jede Buchung als neue Zeilen an PC2.
- Warum keine direkte DB-Korrektur: Hauptbuchzeilen synchronisieren nur als Einfügung — ein geändertes Datum käme
  bei Sync-Server und PC2 nie an.
- Tests: `test/agent-share/sale-date.test.ts`; E2E-Szene I in `test/e2e/agent-i-collected.e2e.mjs`.

## 8a. Sammelrechnung: Rechnungsdatum und „Correct sale date" (22.12.2026, nicht veröffentlicht)

Anlass: ein Verkauf vom 17.12. wurde erst am 22.12. erfasst; die Sammelrechnung trug immer den Tag des Klicks.

- **Create Combined Invoice**: Feld INVOICE DATE. Gemeinsamer Verkaufstag wird vorgeschlagen, bei verschiedenen Tagen heute;
  frühestens der LETZTE Verkaufstag, nie Zukunft, Stichtag und VAT-Quartal wie bei der Einzelrechnung. Verkaufstage bleiben.
  PC2: optionales `invoiceDate` in `transfers.convert_many_to_invoice` (nur wenn abweichend; ohne Feld heute). Ein Primary
  vor dieser Version weist ein mitgeschicktes Datum als unbekanntes Feld ab — es wird nichts gebucht.
- **Correct sale date** (nur am Primary, `src/core/agents/combined-sale-date.ts`): Rechnungstag und ALLE Artikel mit ihrem
  Verkaufstag, eine Transaktion. Unbezahlt oder teilbezahlt. Gleiche Tage: ein Feld; verschiedene: je Artikel, nichts wird
  vereinheitlicht. Grund Pflicht; alte/neue Tage aller Artikel im Protokoll der Rechnung und je geändertem Transfer.
  - Ändert: `invoices.issued_at`, `agent_transfers.sold_at`, Rechnungsbuchung (an ihren Tagen zurück, am neuen Tag neu;
    Beträge je Konto/Zeile müssen gleich sein, sonst Abbruch).
  - Ändert NICHT: Nummer, Fälligkeit, Zahlungen und `received_at`, `final_issued_at`, `created_at`, Kunde, Zeilen, Lager,
    Einstand, Partneranteile. (Die Einzelrechnung verschiebt ihre Fälligkeit weiter mit, §8.)
  - Verkaufspaar: „Sold" bucht am Verkaufstag, die Umwandlung nimmt am Rechnungstag zurück. Das Paar wandert mit neuen
    Zeilen mit — sonst stünden Verkauf und Rechnung an den Tagen dazwischen doppelt.
  - Gesperrt im Schreibpfad: voll bezahlt (auch früher einmal), storniert, Retoure/Gutschrift, Rechnungstag nach der ersten
    Zahlung oder nach der Fälligkeit oder vor dem letzten Verkaufstag, vor der Übergabe, Zukunft, Stichtag, gemeldetes
    Quartal, eigene Abrechnungszahlung/Anteil/Verrechnung am Transfer, alte Fassung, unvollständige Artikelliste.
- Auswertungen: unverändert erst bei Vollzahlung, am Rechnungstag; NBR und Endrechnung am Tag der Vollzahlung.
- Test: `test/agent-share/combined-sale-date.test.ts`. Vor dem Release offen: E2E der beiden Masken (Primary, PC2).

## 9. Übersicht und Auszüge (v0.8.124)

Alle Agentenzahlen (Kachel in Approvals, Agentendetail, Statement, Approval-Druck/-Excel) kommen aus `core/agents/agent-overview.ts`.

| Zahl | Regel |
|---|---|
| Total Sold | tatsächlicher Verkaufspreis |
| Agent Receivable | nur „Agent collected“ |
| Agent Payable | offener Agentenanteil |
| Reclaim | eigene Zahl |
| Customer Receivable | Kundenrechnung bei „I collected“; nur Information (Kundenkonto) |

TRF-2026-00030: Given 130 · Sold 250 · Receivable 0 · Payable 60 · Customer Receivable 250.

Vorher: Sold 190 (Abrechnungsbetrag) und Outstanding 190 — ein Anzeigefehler, die Buchungen blieben unverändert. Details: `docs/invoice-agent-overview-0124.md`.
