# Partner-System — Prüfung der Geschäftslogik gegen die Owner-Regeln (16.12.2026)

Basis: `fix/kleine-korrekturen-0136` (= v0.8.137 + lokale Korrekturen). Nur Prüfung am Code, **nichts geändert**, keine
Tests gelaufen. Geprüfte Kerne: `src/core/partners/item-participation*.ts`, `partner-open-balances.ts`,
`src/core/offsets/partner-*.ts`, `src/stores/partnerStore.ts`, `src/core/repairs/repair-cost-booking.ts`,
`src/core/products/item-costs.ts`, `docs/customer-account/partner-costs-settle-decisions.md`.

Legende: ✅ vollständig · 🟡 teilweise · ❌ fehlt · ⚠️ Befund (aus Code abgeleitet, durch Test zu bestätigen)

## 1. Wie das System heute rechnet (Kurzfassung)

- LATAIF kauft immer beim Lieferanten (Einkauf, Lager, Wareneinsatz unverändert). Partner sind an **Einkaufszeilen**
  beteiligt (`item_participations`, Anteil in Basispunkten, frei; Kostenanteil netto aus dem Zeilenbetrag).
- Geld zwischen LATAIF und Partner: `item_partner_movements` (CONTRIBUTION, PAYOUT, PROFIT_SHARE, PROFIT_CORRECTION,
  OFFSET, SUPPLIER_RETURN, TAKEOVER), Hauptbuch `PARTNER_ITEM_BALANCE` (getrennt vom Gesellschafterkapital).
- Offener Ausgleich je Partner und Zeile (`openBalanceF`, + = LATAIF schuldet):
  `Beiträge − Auszahlungen + Gewinnanteile ± Verrechnungen − Kostenanteil(unverkaufte Stücke) − Anteil aktivierter Zusatzkosten`.
- Gewinn eines Verkaufs (`saleBasisOf`): `Netto (Zeile − VAT bzw. Margin-VAT − Retouren) − Wareneinsatz (Hauptbuch) −
  anteilige tatsächliche Kartengebühr der Rechnung`. Abrechnung manuell („Settle sale") **erst nach Vollzahlung** (FINAL);
  danach jede Abweichung ⇒ `NEEDS_CORRECTION` ⇒ Nachabrechnung nur der Differenz (PROFIT_CORRECTION).

## 2. IST/SOLL

| # | Owner-Regel | IST | Status | Erforderliche Änderung |
|---|---|---|---|---|
| 1a | Frei vereinbarte Anteile (z. B. 50/50) | Basispunkte, Summe 100 %, mehrere Partner je Zeile, Vorschlag gleichmäßig | ✅ | — |
| 1b | LATAIF, Partner oder beide zahlen den Einkauf | LATAIF zahlt den Lieferanten; Partner zahlt **nur bis zu seinem Anteil** (+ Vorsteueranteil) an LATAIF (`PARTNER_ITEM_OVERFUNDED`). Direktzahlung Partner→Lieferant gibt es nur für Werkstattkosten (Methode `partner`), nicht für den Einkauf | 🟡 | Einkaufszahlung „paid by partner" (Soll A/P Lieferant / Haben `PARTNER_ITEM_BALANCE`) nach dem Muster der Werkstatt-Direktzahlung; Überzahlung über den Anteil ⇒ LATAIF schuldet dem Partner (offener Ausgleich +) statt Nein |
| 1c | Offene Einkaufsanteile unabhängig vom Verkauf | Kostenanteil ist ab Einkauf geschuldet; Saldo sofort sichtbar | ✅ | — |
| 1d | Ausgleich voll/teilweise, jederzeit, vor/nach Verkauf | Beitrag, Auszahlung, Verrechnung (Artikel↔Artikel, gegen Kundenrechnung, Store Credit, We Borrowed, offene Einkäufe) jederzeit; Sperren nur bei offener Korrektur/Retoure/Reparatur | ✅ | — |
| 2a | Zusatzkosten anteilig | **Nur alte, aktivierende eigene Reparaturen** (vor dem Stichtag `repairs.own_cost_expense_since`, v0.8.134) erhöhen den Los-Einstand und werden geteilt. Seit v0.8.134 sind Reparaturen und alle „Additional Costs" (`item_costs`: Versand, Reparatur, Polishing, Ersatzteile, Sonstiges) **Betriebsaufwand** — sie fehlen im Partner-Kostenanteil **und** im Partner-Gewinn ⇒ LATAIF trägt sie allein | ❌ | Partner-Zusatzkosten aus `item_costs`-Zuordnungen + Ausgaben eigener Reparaturen eines gemeinsamen Loses lesen (kein Einstand): vor Verkauf als geschuldeter Anteil (wie heute `extraCostShareF`), beim Verkauf im Gewinn abziehen |
| 2b | Berücksichtigen, wer bezahlt hat | LATAIF-Zahlung ⇒ Partner schuldet Anteil; Partner-Direktzahlung an Werkstatt ⇒ Beitrag (`recordPartnerDirectCostInHouse`) — **nur für Reparatur-/Werkstattgold-Ausgaben** | 🟡 | `directCostDocsOf` auf alle `item_costs`-Ausgaben des gemeinsamen Loses erweitern |
| 2c | Kostenbeteiligung jederzeit einforderbar | über offenen Ausgleich (Receivable in `partner-open-balances`) — nur für aktivierte Kosten | 🟡 | folgt aus 2a |
| 2d | Zusatzkosten erhöhen nicht den steuerlichen Einkaufspreis (Margin) | seit v0.8.134 ✅ (Aufwand, Margin-VAT nur aus Einkaufspreis). Alte aktivierende Reparaturen erhöhen weiter den Einstand ⇒ Margin-VAT niedriger | 🟡 | Owner-Entscheidung P3: Altfälle lassen (empfohlen) |
| 2e | ⚠️ Übergang | `pendingOwnRepairCostF` / `ownRepairPendingOn` filtern **nicht** auf `repairCapitalizes`: eine neue (Aufwands-)Reparatur zählt während „in Arbeit" als Partnerkosten (und sperrt Auszahlungen) und **fällt bei „ready" weg**. Partner-Direktzahlung einer solchen Reparatur steht nach „ready" **voll** als sein Anspruch da (100 statt 50) | ⚠️ | Mit 2a vereinheitlichen; bis dahin Filter `repairCapitalizes` bzw. neue Kostenregel — **Test zur Bestätigung zuerst** |
| 3a | LATAIF oder Partner verkauft und erhält den Erlös | Verkauf nur als LATAIF-Rechnung, LATAIF kassiert. Verrechnung „Partnerguthaben gegen Kundenrechnung" nur **bis zum auszahlbaren Guthaben** | 🟡 | Zahlart „collected by partner" an der Rechnung: Soll `PARTNER_ITEM_BALANCE` / Haben Forderung ohne Guthabengrenze (Partner schuldet dann LATAIF) — Erweiterung des bestehenden S4-Wegs |
| 3b | VAT und tatsächliche Kartengebühren vor Aufteilung abziehen | Netto nach VAT/Margin-VAT, Kartengebühr anteilig nach Zeilenbrutto (gemischte Zahlungen, Amex, Refund-Rückholung) | ✅ | — |
| 3c | Einkauf und Zusatzkosten berücksichtigen | Einkauf ✅ (Wareneinsatz aus Hauptbuch); Zusatzkosten nur Altfälle | 🟡 | folgt aus 2a: `profit = Netto − Wareneinsatz − Kartengebühr − Zusatzkosten des Stücks` |
| 3d | Gewinn **und Verlust** nach Anteilen | `profitShareF` vorzeichenbehaftet, Verlust mindert den Anspruch | ✅ | — |
| 3e | Keine Doppelabrechnung | `bookedOf` + Differenzbuchung; `PARTNER_SALE_ALREADY_SETTLED`; Kostenanteil verkaufter Stücke entfällt mit der Abrechnung | ✅ | Zusatzkosten bei 2a genauso: vor Verkauf geschuldet, mit Abrechnung im Gewinn — nie beides |
| 3f | (Zeitpunkt) | Gewinnteilung erst nach **Vollzahlung**, manuell | ✅ | Owner-Frage P4 (automatisch?) |
| 4a | Artikel bleibt nach Retoure gemeinsam | Kundenretoure „In stock" ⇒ Stück zurück im Abschnitt, Abrechnung wird `NEEDS_CORRECTION`, Nachabrechnung bucht Gewinn zurück; „Under repair" für gemeinsame Ware gesperrt, „Write off" teilt den Verlust | ✅ | — |
| 4b | Alternativ vollständige Übernahme durch **einen** Partner | „Take over" = **LATAIF** übernimmt; „Change partners" erlaubt neue Anteile bis 100 % Partner, Ware bleibt aber im LATAIF-Lager | 🟡 | „Take over by partner": Partner kauft die übrigen Anteile zum Einstand; Ware geht über Verkaufsrechnung an den (verknüpften) Partner-Kunden, Gegenwert per Verrechnung mit seinem Saldo |
| 4c | Bisherige Abrechnung, Erstattung, Kosten korrekt | Retourennetto, zurückgeholte Kartengebühr, Wareneinsatz-Rückbuchung fließen in die Nachabrechnung; Lieferantenrückgabe inkl. Zusatzkosten-Verlust nach Anteil | ✅ (ohne neue Zusatzkosten) | folgt aus 2a |
| 5a | Einkaufspreis korrigieren | Einkaufskorrektur gemeinsamer Zeilen **gesperrt** | ❌ | Korrektur zulassen: Kostenanteile neu aus neuem Zeilenbetrag; Partner-Über-/Unterzahlung als offener Ausgleich; abgerechnete Verkäufe ⇒ `NEEDS_CORRECTION` (Wareneinsatz ändert sich) |
| 5b | Verkaufspreis, Zahlungsart, Datum, VAT, Storno, Retoure | jede Änderung von Menge/Netto/Wareneinsatz/Kartengebühr ⇒ `NEEDS_CORRECTION` ⇒ Differenz; Storno ⇒ Gewinn 0; Datum ändert die Grundlage nicht | ✅ | — |
| 5c | Zusatzkosten korrigieren | nur Altfälle (Einstand); `item_costs` ändern wirkt nicht auf Partner | ❌ | folgt aus 2a (Änderung/Entfernen ⇒ Saldo bzw. `NEEDS_CORRECTION`) |
| 5d | Sperren beibehalten | Buchungsstichtag, Rechte (`partner-permissions`, Zahlungsrecht), VAT-Sperre über die Rechnungswege, Primary-only | ✅ | neue Wege übernehmen dieselben Prüfungen |
| 6a | Wer schuldet wem welchen Betrag | Übersicht je Partner und Artikel (`partnerItemsOverview`), Receivables/Payables (`partner-open-balances`) | ✅ | — |
| 6b | Einkaufsbeteiligung, Zusatzkosten, Kapital, Gewinn/Verlust getrennt | Artikelkonto zeigt Beitrag, Auszahlung, Gewinn, Kostenanteil, aktivierte Zusatzkosten; **Kapital** separat (`partnerLedgerFor`: investiert/entnommen) | 🟡 | Ein Partnerkonto-Kopf: Kapital-Saldo + Artikel-Saldo + Summe = „netto schuldet"; Zusatzkosten als eigene Spalte (nach 2a) |
| 6c | Teilzahlungen und Verrechnungen | ✅ (Teilbeträge, Verrechnungen, Storno einzelner Bewegungen) | ✅ | — |

## 3. Rechenbeispiele

Annahme: Einkauf 1.000 (Lieferant ohne VAT), Partner 50/50, Verkauf 1.500 MARGIN per Karte, Gebühr 2,5 % = 37,5,
Reparatur 100 (nach v0.8.134, Aufwand), LATAIF zahlt Lieferant und Werkstatt, Partner zahlt 500 ein.

**Margin-VAT** = (1.500 − 1.000) / 11 = 45,455 (Reparatur zählt nicht ✅). Netto = 1.454,545.

| | IST heute | SOLL |
|---|---|---|
| Vor Verkauf: Partner schuldet | 500 − 500 = **0** (Reparatur 50 fehlt; während „in Arbeit" kurz −50 ⚠️) | **−50** (Reparaturanteil einforderbar) |
| Gewinn | 1.454,545 − 1.000 − 37,5 = **417,045** | − 100 Reparatur = **317,045** |
| Partneranteil | **208,523** | **158,523** |
| Auszahlung nach Abrechnung | 500 + 208,523 = **708,523** | 500 + 158,523 = **658,523** (hat er die 50 vorher gezahlt: 708,523) |
| Ergebnis LATAIF | 208,523 − 100 = **108,523** | **158,523** |

**Partner zahlt alles (1b):** Einkauf 1.000 vom Partner direkt bezahlt. IST: nicht erfassbar (Beitrag max. 500).
SOLL: Soll A/P / Haben Partnerausgleich 1.000 ⇒ LATAIF schuldet ihm +500 bis zum Verkauf; nach Verkauf (Gewinn 417,045 ohne
Reparatur) Auszahlung 1.000 + 208,523 = 1.208,523.

**Verlust (3d):** Verkauf 900 MARGIN bar ⇒ Margin-VAT 0, Gewinn −100 ⇒ Partner −50 ⇒ Auszahlung 500 − 50 = 450 ✅ (heute so).

**Partner verkauft und kassiert (3a):** Rechnung 1.500 an Endkunde, Zahlart „collected by partner" ⇒ Forderung gegen Partner
1.500. Abrechnung: Partner schuldet 1.500 − (500 Einlage + 208,523 Gewinn) = **791,477** an LATAIF. IST: nur bis zum
auszahlbaren Guthaben verrechenbar.

**Retoure nach Abrechnung (4a):** Kunde gibt zurück, Erstattung 1.500, Kartengebühr 37,5 zurückgeholt ⇒ Gewinn 0 ⇒
PROFIT_CORRECTION −208,523; Stück wieder gemeinsam, Partner schuldet erneut seinen Anteil, sein Einlageguthaben bleibt ✅.

## 4. Erforderliche Änderungen (Reihenfolge, Wiederverwendung)

1. **Zusatzkosten für Partner (2a–c, 3c, 5c, 2e)** — höchste Priorität (Geldwirkung). Eine Funktion
   `jointItemCostsF(purchaseLineId)` aus `item_costs`-Zuordnungen und Ausgaben eigener Aufwands-Reparaturen des Loses;
   in `lineStateOf` (unverkaufte Stücke ⇒ geschuldeter Anteil) und `saleBasisOf` (verkauftes Stück ⇒ Gewinnabzug) einsetzen,
   `sameBasis` um `extraCostF` erweitern (Änderung ⇒ Nachabrechnung). Direktzahlung über `directCostDocsOf` erweitern.
   Margin-VAT unberührt. Bestehende Abrechnungen: Grundlage ohne `extraCostF` gilt als 0 ⇒ **keine** stille
   Nachabrechnung alter Verkäufe (Owner P1).
2. **Partner zahlt Einkauf / über Anteil (1b)** — Muster Werkstatt-Direktzahlung auf `purchase_payments`.
3. **Partner kassiert (3a)** — Erweiterung S4-Verrechnung ohne Guthabengrenze.
4. **Übernahme durch Partner (4b)** — Verkauf an verknüpften Partner-Kunden + Verrechnung.
5. **Einkaufskorrektur gemeinsamer Zeilen (5a)** — eigener Schritt, größter Eingriff.
6. **Partnerkonto-Kopf (6b)** — reine Anzeige.

Jeder Schritt: Primary-only wie heute, PC2 über bestehende Partner-Bridge-Befehle, Tests nach `docs/ai/test-standard.md`
(Rechenkern, Haus, Hauptbuch-Audit, E2E Partnerseite).

## 5. Offene Owner-Entscheidungen

| # | Frage | Empfehlung |
|---|---|---|
| P1 | Zusatzkosten seit v0.8.134 an schon **abgerechneten** gemeinsamen Verkäufen nachträglich teilen? | nein, nur offene/neue |
| P2 | Partner zahlt mehr als seinen Anteil (bis ganzer Einkauf): als Guthaben gegenüber LATAIF zulassen? | ja |
| P3 | Alte aktivierte Reparaturen (Einstand, niedrigere Margin-VAT) unverändert lassen? | ja |
| P4 | Gewinnteilung weiter erst nach Vollzahlung und per Knopf? | ja |
| P5 | Partner-Übernahme: zum Lager-Einstand oder zu vereinbartem Preis (mit Gewinnteilung)? | vereinbarter Preis als Verkauf |
| P6 | Welche `item_costs`-Kategorien teilen (auch Versand/Sonstiges)? | alle, die dem gemeinsamen Artikel zugeordnet sind |
