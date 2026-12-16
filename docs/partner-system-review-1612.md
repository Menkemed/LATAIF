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
| 2e | ⚠️ Übergang | `pendingOwnRepairCostF` / `ownRepairPendingOn` filtern **nicht** auf `repairCapitalizes`: eine neue (Aufwands-)Reparatur zählt während „in Arbeit" als Partnerkosten (und sperrt Auszahlungen) und **fällt bei „ready" weg**. Partner-Direktzahlung einer solchen Reparatur steht nach „ready" **voll** als sein Anspruch da (100 statt 50) | ❌ **bestätigt (§5)** | Mit 2a vereinheitlichen (Filter `repairCapitalizes` + neue Kostenregel) |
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

## 5. Befund 2e — Verhaltensprobe (16.12.2026): BESTÄTIGT

Probe `test/partner-items/partner-repair-expense-2e.probe.ts` (kein Gate, nicht im Node-Sweep; echte Häuser: Einkauf,
Reparatur, Ausgabenzahlung, Rechnung, Abrechnung; Ergebnis 38/0). Einkauf 1.000 von LATAIF bezahlt, Partner 50/50 zahlt
500 ein, eigene Reparatur 100 am gemeinsamen Los, Verkauf 1.500 MARGIN bar, danach „Settle sale".
„NEU" = Reparatur nach dem Stichtag v0.8.134 (Aufwand), „ALT" = davor (Einstand). Offen: + = LATAIF schuldet Partner.

| Fall | angelegt | in Arbeit | ready | SOLL ready | Gewinnanteil IST / SOLL |
|---|---|---|---|---|---|
| NEU, LATAIF zahlt 100 | 0 | −50 | **0** | −50 | **227,273** / 177,273 |
| NEU, Partner zahlt 100 direkt | 0 | +50 | **+100** | +50 | 227,273 / 177,273 |
| NEU, LATAIF 60 + Partner 40 | 0 | −10 | **+40** | −10 | 227,273 / 177,273 |
| NEU, Zahlung erst nach ready (LATAIF / Partner / beide) | 0 | −50 | 0 / +100 / +40 | −50 / +50 / −10 | 227,273 / 177,273 |
| ALT, LATAIF zahlt (Kontrolle) | 0 | −50 | −50 ✅ | −50 | 181,818 ✅ |
| ALT, Partner zahlt (Kontrolle) | 0 | +50 | +50 ✅ | +50 | 181,818 ✅ |

Weitere Messungen:
- **Margin-VAT-Basis:** NEU Los und Rechnungszeile 1.000, Margin-VAT 45,455 ✅ (Reparatur erhöht den Einkaufspreis nicht).
  ALT 1.100, Margin-VAT 36,364 (alte Regel).
- **Keine Doppelerfassung im Hauptbuch:** in allen 8 Fällen ausgeglichen; `PARTNER_ITEM_BALANCE` und A/P Hauptbuch = Bestand.
  Der Fehler ist eine **fehlende** Kostenteilung, keine doppelte.
- **Sperre:** Auszahlungen sind schon ab „angelegt" bis „ready" gesperrt (`PARTNER_REPAIR_PENDING`), auch in NEU, obwohl
  danach kein Anteil bleibt. Nach „ready" ist das volle Guthaben auszahlbar (Probe zahlte 1 BHD aus — daher 826,273 statt
  827,273 im Endstand der Partner-Fälle).
- **Wirkung je Reparatur (NEU, 50/50, 100):** LATAIF zahlt ⇒ LATAIF trägt 100 statt 50 und zahlt beim Verkauf 50 zu viel
  Gewinnanteil aus; Partner zahlt ⇒ Partner bekommt die 100 voll erstattet **und** 50 zu viel Gewinn.

Ursache (Code): `lineStateOf` teilt nur, was im Los-Einstand steht; `pendingOwnRepairCostF`/`ownRepairPendingOn` zählen
Reparaturen ohne Prüfung von `repairCapitalizes`; `saleBasisOf` zieht keine Aufwands-Zusatzkosten ab.

## 6. Owner-Entscheidungen P1–P6 (einzeln, mit Beispiel)

Gemeinsames Beispiel: Uhr für 1.000 gekauft, LATAIF und Partner je 50 %, Partner hat seine 500 eingezahlt.

### P1 — Zusatzkosten an schon abgerechneten Verkäufen nachträglich teilen?
Seit v0.8.134 wurden Reparaturen gemeinsamer Artikel nicht geteilt (§5). Ist ein solcher Verkauf schon abgerechnet und
ausgezahlt, hat der Partner 50 zu viel Gewinnanteil bekommen (227,273 statt 177,273).
- **Ja:** Nachabrechnung −50 je betroffenem Verkauf; der Partner schuldet LATAIF 50 (Verrechnung oder Rückzahlung).
- **Nein:** abgeschlossene Abrechnungen bleiben; die Regel gilt nur für noch nicht abgerechnete Artikel.
- Empfehlung: **erst Liste der betroffenen Fälle aus der Produktion (nur lesen), dann entscheiden**; Vorgabe „nein".

### P2 — Darf der Partner mehr als seinen Anteil zahlen?
Heute: Partner kann höchstens 500 (seinen Anteil) einzahlen. Zahlt er den ganzen Einkauf 1.000 direkt an den Lieferanten,
lässt sich das nicht erfassen.
- **Ja:** 1.000 als Partnerzahlung; LATAIF schuldet ihm 500 (sichtbar im Partnerkonto), ausgeglichen per Auszahlung,
  Verrechnung oder beim Verkauf (dann 1.000 + Gewinnanteil).
- **Nein:** wie heute; LATAIF zahlt den Lieferanten, der Partner nur seinen Anteil.
- Empfehlung: **ja**.

### P3 — Alte aktivierte Reparaturen unverändert lassen?
Reparaturen vor v0.8.134 stehen im Los-Einstand (1.000 + 100 = 1.100). Folge beim Verkauf 1.500 MARGIN: Margin-VAT
(1.500 − 1.100)/11 = 36,364 statt 45,455 — die Reparatur senkt die VAT, entgegen der neuen Regel.
- **Lassen:** keine Umbuchung, keine Änderung gemeldeter VAT; nur neue Kosten folgen der neuen Regel.
- **Umstellen:** Einstand auf 1.000 zurück, Reparatur als Aufwand; Margin-VAT steigt, bei gemeldeten Quartalen gesperrt.
- Empfehlung: **lassen** (Buchhalter bestätigen).

### P4 — Gewinnteilung weiter erst nach Vollzahlung und per Knopf?
Verkauf 1.500, Kunde zahlt 500 an, Rest später.
- **Heute:** keine Gewinnteilung, bis die Rechnung voll bezahlt ist; dann „Settle sale" von Hand.
- **Alternative:** sofort bei Rechnung (Gewinn steht fest, Partner hat Anspruch vor dem Geldeingang) oder automatisch bei
  Vollzahlung (ohne Knopf).
- Empfehlung: **wie heute** (kein Anspruch auf Geld, das noch nicht da ist; Knopf zeigt die Grundlage vor dem Buchen).

### P5 — Partner übernimmt den Artikel ganz: zu welchem Wert?
Uhr steht mit 1.100 im Lager (inkl. alter Reparatur), Marktwert 1.400, Partner will sie allein.
- **Zum Einstand (1.100):** Partner zahlt LATAIF dessen Anteil 550; kein Gewinn.
- **Zu vereinbartem Preis als Verkauf (1.400):** Rechnung an den Partner (als Kunde), Gewinn 300 − Margin-VAT wird geteilt;
  die Rechnung wird mit seinem Saldo verrechnet.
- Empfehlung: **vereinbarter Preis als Verkauf** (VAT und Bestand laufen über die normale Rechnung).

### P6 — Welche Zusatzkosten werden geteilt?
„Additional Costs" am Artikel: Versand 20, Reparatur 100, Polishing 30, Ersatzteil 50, Sonstiges 10 = 210.
- **Alle zugeordneten:** Partner trägt 105.
- **Nur Reparatur/Polishing/Ersatzteile:** Partner trägt 90; Versand und Sonstiges trägt LATAIF.
- Empfehlung: **alle, die dem gemeinsamen Artikel ausdrücklich zugeordnet sind** (die Zuordnung ist die Entscheidung im
  Einzelfall). Margin-VAT bleibt in jedem Fall unberührt.

## 7. Umsetzung (Owner-Freigabe 16.12.2026)

### Etappe 1 — Zusatzkosten (P6) + Befund 2e
- Aufwands-Zusatzkosten eines Abschnitts: eigene Reparatur in Aufwandsform (nach `repairs.own_cost_expense_since`) und
  „Additional Costs" (`item_cost_entries` mit Betrag). Zuordnung zum Abschnitt über Los/Einkaufszeile und Zeitraum
  (`epochExpenseCosts`), ohne Schemaänderung. Betrag = Ausgabe brutto.
- Vor dem Verkauf: Partner schuldet `Anteil × (Kosten − bereits abgerechnete)`; beim „Settle sale" mindern die Kosten der
  verkauften Stücke den Gewinn (`basis.extra`) und fallen aus dem geschuldeten Anteil — nie doppelt. Spätere Kost / Entfernen
  ⇒ Abrechnung NEEDS_CORRECTION, Differenz per PROFIT_CORRECTION (P7).
- Margin-VAT-Basis unverändert (Kosten nie im Einstand).
- Stichtag `partners.expense_cost_share_since` (einmal je DB beim Start gesetzt): ältere Kosten bleiben LATAIF-Aufwand (P1).
- 2e: `pendingOwnRepairCostF`/`ownRepairPendingOn` zählen nur noch aktivierende (Alt-)Reparaturen; keine „ready"-Sperre und
  kein Verschwinden des Anteils bei Aufwandsreparaturen. Altform unverändert (P3).
- Direktzahlung durch den Partner auch für offene „Additional Costs" mit Lieferant (`directCostDocsOf`).
- Gemischte Lose (eigen + gemeinsam im Lager): Kost mit Betrag abgewiesen (`ITEM_COST_JOINT_LOT_AMBIGUOUS`), Notiz erlaubt.
- Eigene Arbeitszeit ohne Ausgabe wird nicht geteilt (keine Kostenzeile).
- Regressionstest `test/partner-items/partner-expense-costs.test.ts` (ersetzt die Probe 2e).

### Etappe 2 — Direktzahlung an den Lieferanten, Vorfinanzierung (P2) — `ad6ad4ef`
- „Paid supplier directly": Einlage mit Methode `supplier` → Partnerbewegung CONTRIBUTION/`direct`, Einkaufszeile `offset` mit Referenz `PARTNER-DIRECT` (kein Geld bei LATAIF), Buchung Verbindlichkeit Lieferant / Partnerkonto. Höchstens offener Einkaufsrest.
- „Partner pre-finances more" (`beyondShare`): Einzahlung über den eigenen Anteil hinaus bis zum Anteil der anderen + Vorsteuer.
- Storno/Einkaufs-Storno/-Retoure/-Bearbeitung gesperrt, solange eine PARTNER-DIRECT-Zeile lebt (Rücknahme zuerst am Partnerartikel). Test `partner-direct-purchase` 31/0.

### Etappe 3 — Verkaufserlös durch den Partner erhalten — `2b5ca7d0`
- Methode `collected` (PAYOUT mit Rechnung): Rechnungszahlung `partner_offset` (Partnerkonto / Forderung Kunde), höchstens Rechnungsrest, kein Höchstbetrag aus dem Saldo (kassiert er mehr, schuldet er LATAIF die Differenz). Aufheben über die Rechnungszahlung. Test `partner-collected` 28/0.

### Etappe 4 — Übernahme zum frei vereinbarten Preis (P5) — `2c8105d7`
- LATAIF: `agreedPrice` → TAKEOVER je Partner = Anteil × (Preis − Einstand), gebucht wie Gewinnanteil; keine Neubewertung, kein Verkauf.
- Partner: normale Rechnung an seinen verknüpften Kunden (Steuerart des Artikels), bezahlt gegen sein Partnerkonto, sofort abgerechnet; Voraussetzung „Link to client". Rücknahme über die Rechnung (Zahlung entfernen / stornieren) und „Correct settlement". Test `partner-takeover-price` 22/0.

### Etappe 5 — Einkaufspreiskorrektur gemeinsamer Zeilen — `053b114c`
- Erlaubt, solange die Beteiligung die vom Einkauf ist, nichts verkauft/zurückgegeben und nur Ein-/Auszahlungen gebucht sind; Kostenanteile, Abschnittswert und Stück-Einstand folgen in derselben Transaktion. Sonst `PURCHASE_EDIT_PARTNER_LINE` mit Begründung. Pin `purchase-edit` G (D9) umgestellt. Test `partner-joint-price` 14/0.

### Etappe 6 — Partnerkonto — `1bca1138`
- Block PARTNER ACCOUNT in der Partnerkarte: Kapital und gemeinsame Artikel getrennt, Artikelseite aufgeschlüsselt, Gesamt = Kapital + Artikel. Gebuchter Teil = Hauptbuch PARTNER_ITEM_BALANCE; Kosten- und Zusatzkostenanteil unverkaufter Stücke sind (wie bisher) noch nicht gebucht. Test `partner-account` 20/0.

### P1 — Altfälle (Kopie der Sicherung `2026-12-16_nach-v0.8.137`, nur gelesen, danach gelöscht)
- 3 gemeinsame Zeilen (PUR-34 Rolex Datejust 36, PUR-37 Omega Constellation, PUR-66 Rolex Datejust 31; je Dr Khalid 50 %), alle unverkauft, ohne Partnerbewegungen, ohne Abrechnung, ohne Zusatzkosten, ohne eigene Reparatur. **Kein Altfall betroffen**; P3 (alte aktivierte Reparaturen) ebenfalls ohne Fall.

### P7 — Korrigierbarkeit
- Jede neue Bewegung: Storno + Neuerfassung mit Verlauf (Bewegung bleibt als storniert sichtbar, `party_offsets` REVERSED, Einkaufszeile `voided_at`). Betrag/Datum/Methode/Zuordnung/zahlende Person werden so korrigiert; Rechnung/Einkauf über ihre bestehenden Korrekturwege, abhängige Salden folgen aus den Bewegungen.
