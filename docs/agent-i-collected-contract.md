# Agent Sale — „I collected from customer" (v0.8.121, Owner-Freigabe 03.12.2026)

Kanonische Beschreibung. Code: `src/core/agents/agent-share.ts` (Kern), `agent-share-house.ts` (Hausfolgen Primary/PC2),
`src/core/bridge/agent-share-commands.ts` (Fernbefehle), UI `src/components/agents/AgentSharePanel.tsx`,
`AgentCollectionFields.tsx`, Statement `src/core/pdf/agent-settlement-statement.ts`.
Beweise: `test/agent-share/i-collected.test.ts` (Verhalten, 150 Prüfungen), `test/e2e/agent-i-collected.e2e.mjs` (Primary + PC2).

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
   Agentengeld wird nie ungeprüft zur Endkundenzahlung.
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
- **Auslegung zur Owner-Prüfung:** Bei Margin-Rechnungen ist die Rechnungs-VAT die VAT auf die GESAMTE Marge (Verkauf −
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
- **Rückforderung:** Sinkt der Anteil unter das Ausgezahlte (z. B. durch eine Retoure), zeigt das Panel „Reclaim". Die
  Rückzahlung wird als „Record repayment by agent" gebucht.
- **Verrechnung:** nur manuell, nie automatisch. Gegen eine offene Agent-collected-Forderung desselben Agenten (verkauft,
  ohne Rechnung). Ein Verrechnungsziel ist gegen Convert, Delete und Cancel geschützt.
- **Storno** einer Zahlung, Rückzahlung oder Verrechnung nur mit Grund. Der Anteil selbst folgt der Rechnung und ist nicht
  von Hand stornierbar.
- Agentenseite: Forderungen (Agent collected) und Verbindlichkeiten bzw. Rückforderungen (I collected) getrennt, dazu ein
  druckbares **Settlement Statement**.

## 5. Korrekturen und Undo

- Undo Convert nur innerhalb der bestehenden Rechnungssperren und nur ohne Agentenauszahlungen oder Verrechnungen. Danach
  ist der Transfer wieder „Agent collected sold" mit der ursprünglichen Forderung.
- Die VAT-Sperre, der Buchungsstichtag und die Audit-Historie (`audit_log`) gelten unverändert.

## 6. Primary und PC2

- Neue Fernbefehle (Rust `REMOTE_OPS`, Registry 137 Buchungen / 225 Rust):
  `transfers.set_collection` (Abzüge am Transfer) und `agents.share_movement` (pay, repay, offset, reverse).
  Beide laufen über einen dauerhaften Befehlsnachweis, eine Wiederholung derselben Kennung bucht nichts doppelt.
- Bestehende Befehle mit optionalen Feldern: `transfers.create` / `transfers.mark_sold` (`deductVat`, `deductCardFees`),
  `transfers.convert_to_invoice` (`collection: 'CUSTOMER'` + Abzüge, nur zusammen erlaubt).
- **Alter PC2:** schickt keine dieser Felder und landet daher immer auf „Agent collected". Er kann keine falsche
  Abrechnungsart auslösen.

## 7. Referenzfall TRF-2026-00030

Cost 130, Our Price 130, Verkauf 250, Split 50/50 → Kundenrechnung 250, Margin-VAT 10,909, Anteil ohne Abzüge 60,
Wareneinsatz 130 einmal, Forderung 190 rückgebucht (Test `i-collected.test.ts`, E2E Szene A).
**PINV-2026-000058 bleibt produktiv unverändert**, bis die Installation und eine gesonderte Owner-Freigabe vorliegen.
