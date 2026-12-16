# Consignment — „Deduct VAT" und „Deduct Card Fees" (Analyse + Implementierungsplan)

Stand 16.12.2026, Basis `fix/kleine-korrekturen-0136` (= v0.8.137 + lokale Korrekturen). **Nur Plan — nichts umgesetzt.**

Owner-Vorgabe: beide Abzüge wie bei Approval, je Kommission beim Einliefern wählbar, vor dem Verkauf änderbar, unabhängig,
Vorgabe aus. Percentage und Cost + Split rechnen auf Basis der Abzüge, Agreed + Excess bleibt unverändert. Tatsächliche
Kartengebühren aller Zahlungen (auch spätere Teilzahlungen). Bereits ausgezahlte Einlieferer → bestehende Rückforderung.
Bestand und historische Abrechnungen bleiben unverändert.

---

## 1. Befund (Code, nicht angenommen)

### 1.1 Approval / Agent „I collected" (Vorbild)
- `src/core/agents/agent-share.ts`: Flags in eigener Tabelle `agent_transfer_collection` (`deduct_vat`, `deduct_card_fees`).
- Reine Rechnung `computeAgentShare`: `Basis = max(0, Überschuss − VAT? − Kartengebühren?)`, `Anteil = Basis × Agent-%`.
- Zahlen aus `invoiceFigures(invoiceId)`: Brutto/VAT nach Gutschriften (VAT aus `invoice_lines`), Kartengebühren = Summe
  der nicht stornierten `expenses` mit `category='CardFees' AND related_module='invoice'` (erfasst Normal/Amex/Debit,
  gemischte Zahlungen, spätere Teilzahlungen; Refund mindert sie über `refundCardFeePortion`).
- Differenz-Abgleich: `reconcileAgentShare` bucht nur `Soll − Gebucht` als neue SHARE-Bewegung (`agent_share_movements`,
  Hauptbuch `postAgentShareMovement`). Ausgelöst über `onLedgerSourceTouched` (INVOICE, PAYMENT, CREDIT_NOTE, EXPENSE,
  REFUND, SALES_RETURN_COGS) → `runAtOuterCommit`, scheitert er ⇒ ganze Transaktion rollback-only. Idempotent, Spiegel
  bucht nie neu.
- Rückforderung: `outstanding < 0` ⇒ REPAYMENT/OFFSET; „Correct VAT" weist bei ausgezahltem Anteil ab (`AGENT_SHARE_SETTLED`).
- Wichtig: der Agentenanteil ist **Aufwand**, nicht Wareneinsatz ⇒ beeinflusst die Margin-VAT der Rechnung nicht.

### 1.2 Consignment (Payout A seit v0.8.125)
- Ökonomie-SSOT `src/core/consignment/economics.ts` → `computeConsignmentSale(con, salePrice)` (percent / consignor_fixed /
  cost_split). Wird von Store-Buchung **und** allen Vorschauen genutzt.
- „Record Sale" (`consignmentStore.recordSales`): je Einlieferer **ein Einkauf** (`createPurchase`, Zeilenbetrag =
  `consignorPurchaseAmount(econ)` = `econ.payout`), danach die Rechnung. Der Einkauf ist das Los ⇒ **Einstand der
  Rechnungszeile** (`consignorLotCost`) ⇒ **Basis der Margin-VAT** (`consignmentLineAmounts`).
- Auszahlung = Zahlungen auf diesen Einkauf (`purchase_payments`, auch `credit`/`offset`); Einlieferer-Sicht
  `consignor-side.ts` liest offen/bezahlt aus den Einkäufen.
- Korrekturen: `mixed-invoice-correction.ts` ändert Einkaufsbeträge (Einstand folgt) inkl. **E2-Pflichtwahl
  `credit`/`refund`** bei Überzahlung (`CONSIGNOR_OVERPAY_CHOICE_REQUIRED`, `assertSupplierOverpayMutable`).
- Storno/Rückgabe: `consignment-reversal-house.ts` (Cancel Sale über `reverseInvoiceInHouse` + `cancelPurchaseInHouse`,
  Post-Sale Return über Einkaufsretoure mit Pflicht-Rückzahlung bzw. Lieferanten-Guthaben).
- Vor dem Verkauf änderbar: `payout-edit.ts` (gesperrt sobald `sale_price`/`payout_amount` gebucht).
- VAT-Sperre `tax/vat-period-lock.ts`: Fingerabdruck je FINAL-Rechnung enthält **Steuerart, Beträge, Einstand** und Zahlungen
  (nicht die Kartengebühr-Ausgaben).
- „Correct VAT" (`vat-correction.ts`) hält ausdrücklich **den Betrag des Einlieferers** und den Einstand fest.
- Sync: Tabellen-/Feld-Allowlist (`apply-change.ts`: unbekannte Spalte ⇒ `SYNC_FIELD_NOT_ALLOWED`, unbekannte Tabelle ⇒
  `SYNC_TABLE_NOT_ALLOWED`). Bridge `consignments.create/update` lehnt unbekannte Felder ab (`onlyKnownFields`).
  Mobile legt Kommissionen über `consignments.create` an (`src-tauri/src/sync/mobile_consignment_*`).

### 1.3 Kernunterschiede, die den Plan bestimmen
1. **Zirkularität bei MARGIN:** Abzug VAT ⇒ Auszahlung sinkt ⇒ Einstand sinkt ⇒ Margin-VAT steigt ⇒ Auszahlung sinkt …
   Beim Agenten gibt es das nicht (Anteil = Aufwand). Lösung: Fixpunkt (konvergiert nach 2–3 Schritten, Faktor ≤ 1/11) oder
   geschlossene Formel; Ergebnis muss die VAT der Zeile **exakt** treffen (keine Doppel-/Fehlerfassung).
2. **Kartengebühren entstehen später** (Teilzahlungen, Zahlwegwechsel, Refund). Würden sie den Einkauf (Einstand) ändern,
   änderte jede Kartenzahlung nachträglich Einstand + Margin-VAT der Rechnung (Hauptbuch-Neubuchung, VAT-Sperre,
   Fingerabdruck). ⇒ Empfehlung: Kartengebühr **nicht** über den Einkauf, sondern als eigene Weiterbelastung (§3.3).
3. Mehrere Kommissionen / eigene Zeilen auf **einer** Rechnung ⇒ Kartengebühren sind je Rechnung, nicht je Zeile ⇒
   Aufteilung nötig (§3.4).

---

## 2. Rechenregeln (Vorschlag)

Bezeichnungen: S = Kundenpreis der Zeile inkl. VAT, V = VAT der Zeile (Margin: interne VAT, VAT 10 %: ausgewiesene,
Zero: 0), F = Kartengebühr-Anteil der Zeile, r = Provision %, c = Kost (cost_split), s = Shop-% (cost_split).

| Modell | ohne Abzug (heute) | mit Abzügen (neu) |
|---|---|---|
| Percentage | P = S·(1−r) | Basis B = max(0, S − V? − F?); P = B·(1−r) |
| Cost + Split | P = c + (S−c)·(1−s), unter c: P = c (Unterdeckung) | Gewinn G = max(0, S − c − V? − F?); P = c + G·(1−s); unter c unverändert (P = c) |
| Agreed + Excess | P = Agreed | **unverändert** (Flags wirkungslos, in der Maske ausgegraut) |

Umsetzung in zwei Teilen (siehe §3):
- **P_VAT** = Auszahlung mit VAT-Abzug, ohne Kartengebühr ⇒ steht im **Einkauf** (Einstand) ab Record Sale.
- **Weiterbelastung W = P_VAT − P_VAT+F** ⇒ eigene Bewegung, laufend nach tatsächlichen Gebühren abgeglichen.
  Percentage: W = (1−r)·F. Cost + Split: W = (1−s)·(min(F, G_VAT)) (nie unter Kost). Agreed: W = 0.

Margin-Zirkel (Einlieferer ohne VAT, Zeile MARGIN): V = (S − P)/11.
- Percentage: P = 10·k·S / (11 − k), k = 1−r.
- Cost + Split: P = c + k·(S − c − (S−P)/11), k = 1−s ⇒ P = (c·(1−k) + k·S − k·S/11) / (1 − k/11).
- Implementierung generisch per Fixpunkt über die vorhandenen Funktionen (`consignorLotCost` → `consignmentLineAmounts`),
  bis |ΔP| < 0,0005, Abbruch nach 10 Schritten mit Fehler; danach Prüfung `B = S − V(P)` exakt. VAT 10 %: V = S/11 fest,
  kein Zirkel. Zero: V = 0. Einlieferer mit VAT 10 % (Einkauf netto): gleiche Iteration (Einstand = P·10/11).

---

## 3. Implementierungsplan

### 3.1 Daten (Stufe 1)
- Neue Tabelle **`consignment_deductions`** (`consignment_id` PK, `branch_id`, `deduct_vat`, `deduct_card_fees`,
  `updated_at`, `updated_by`) — analog `agent_transfer_collection`, **keine neuen Spalten an `consignments`**
  (alte PC2 würde Zeilen mit unbekannter Spalte als Sync-Gift abweisen). Fehlt die Zeile ⇒ beide aus ⇒ Bestand
  unverändert. Kein Backfill.
- Neue Tabelle **`consignment_fee_movements`** (id, branch_id, consignment_id, invoice_id, purchase_id, consignor_id,
  kind `RECHARGE`, amount ± Differenz, occurred_at, basis JSON, created_at/by, reversed_at/by/reason) — analog
  `agent_share_movements`.
- Basis der VAT-Entscheidung beim Verkauf einfrieren: `basis` JSON in einer Movement-Zeile **oder** Feld im Audit
  (`deductVat`, V, P_ohne, P_mit) — für Anzeige/Nachvollzug.
- `database.ts` Migration, `sync-business-schema.json` (beide Tabellen), `primary-mirror.ts` (Recovery-Spiegel,
  §15.7-Liste), Filial-Lesepfad (nur lesen) prüfen, Tests der Schema-Liste anpassen.

### 3.2 Einliefern / Bearbeiten vor Verkauf
- Maske Neu/Bearbeiten (`src/pages/consignments/*`, `consignment-create.ts`): zwei Checkboxen „Deduct VAT", „Deduct card
  fees", Vorgabe aus; bei Agreed + Excess ausgegraut mit Hinweis.
- Bridge: `consignments.create` / `consignments.update` um optionale `deductVat`/`deductCardFees` (bool) erweitern
  (`onlyKnownFields`-Liste, Rechte-Tabelle). PC2/Mobile ohne Felder ⇒ aus (rückwärtskompatibel). Mobile-UI optional
  später (Stufe 3).
- Änderbar nur solange `payout-edit.ts`-Regel gilt (kein Verkauf gebucht); nach dem Verkauf ⇒ `CONSIGNMENT_DEDUCTIONS_LOCKED`.
  Audit-Eintrag je Änderung, Revision steigt (wie `writeCollection`).

### 3.3 Record Sale (VAT-Abzug) und Weiterbelastung (Kartengebühr)
- `economics.ts`: neue reine Funktion `computeConsignmentSaleWithDeductions(con, S, {vat, fee, deductVat, deductCardFees})`
  — **alte Funktion unverändert** (alle Altpfade und Vorschauen ohne Flags rechnen identisch). Vorschauen (Liste,
  Detail, Sold-Dialog, gemischte Rechnung) rufen die neue Funktion nur, wenn eine Flag-Zeile existiert.
- `recordSales`: bei `deductVat` P_VAT per Fixpunkt (§2) → Einkaufsbetrag/Einstand; Rechnungszeile rechnet mit diesem
  Einstand ⇒ Zeilen-VAT = abgezogene VAT. E7-Prüfung (`consignmentVatShortfall`) und Unterdeckung bleiben.
- Kartengebühr: **`reconcileConsignmentFees(consignmentId)`** = Soll W (aus aktueller Zeilen-VAT, aktuellen
  Kartengebühren der Rechnung, Aufteilung §3.4) − gebuchte Summe ⇒ eine RECHARGE-Bewegung mit Differenz. Auslöser:
  derselbe Haken `onLedgerSourceTouched` (INVOICE, PAYMENT, CREDIT_NOTE, EXPENSE, REFUND, SALES_RETURN_COGS) über
  `invoice_id` der Kommission → `runAtOuterCommit`, Fehler ⇒ rollback-only (identisch zum Agenten).
- Buchung einer Bewegung (neue Quelle `CONSIGNMENT_FEE_RECHARGE`): Soll Verbindlichkeit Einlieferer (Lieferant) /
  Haben Kartengebühren-Aufwand (Erstattung). Die CardFees-Ausgabe selbst bleibt voll ⇒ keine Doppelerfassung; Netto-
  Aufwand = unser Anteil.
- Wirkung auf die Schuld (Wiederverwendung): Einkauf offen ⇒ als **`purchase_payments` method `offset`** (Notiz „Card fee
  share") — `remaining_amount`, Einlieferer-Sicht, Bezahlstatus laufen unverändert. Einkauf schon voll bezahlt ⇒
  **bestehende Überzahlungslogik**: Lieferanten-Guthaben (`credit`, Verrechnung mit künftigen Auszahlungen, Rückforderung
  über die bestehende Guthaben-Erstattungsmaske). Negative Differenz (Gebühr erstattet/Zahlweg auf Bar) ⇒ zuerst das
  Guthaben bzw. die offset-Zahlung zurücknehmen, dann Einkauf wieder offen.
- Datum der Bewegung = Tag der auslösenden Gebühr (nicht Verkaufstag) ⇒ „Correct sale date" braucht **kein**
  Verschieben (anders als `moveShareToDate`).

### 3.4 Aufteilung der Kartengebühr auf Zeilen
Rechnungsgebühr F_inv × (Brutto der Kommissionszeile nach Gutschriften / Rechnungsbrutto nach Gutschriften). Rundung auf
3 Stellen, Rest auf die letzte Kommissionszeile. Eigene Zeilen tragen ihren Anteil selbst (kein Abzug).

### 3.5 Folgen in bestehenden Wegen
| Weg | Regel |
|---|---|
| Teilzahlung später mit Karte | Gebühr-Expense entsteht ⇒ Abgleich ⇒ RECHARGE (offset oder Guthaben). |
| Gemischte Zahlarten / Amex / Debit | über die tatsächlichen CardFees-Ausgaben, nichts nachgerechnet. |
| Change payment method (v0.8.123) | storniert/bucht CardFees ⇒ Abgleich bucht Differenz. |
| Refund / Retoure mit Gebührenrückholung | `refundCardFeePortion` mindert CardFees ⇒ Differenz negativ. |
| Post-Sale Return | vor der Einkaufsretoure alle RECHARGE-Bewegungen der Kommission gegenbuchen (offset-Zahlungen zurücknehmen bzw. Guthaben auflösen); Rückzahlungspflicht des Einlieferers = was er tatsächlich bar erhielt. |
| Cancel Sale | dito vor `cancelPurchaseInHouse`; bestehende Sperre bei ausgezahltem Einlieferer (`CONSIGNMENT_CONSIGNOR_SETTLED`) bleibt. |
| Mixed-Invoice-Korrektur (Preis/Steuerart) | P_VAT mit der neuen Funktion neu; Einkaufsbetrag folgt über den bestehenden Weg inkl. E2-Pflichtwahl credit/refund; danach Fee-Abgleich. |
| Correct VAT | Kommissionszeile mit `deductVat`: Stufe 1 **abweisen** (`CONSIGNMENT_DEDUCT_VAT_LOCKED`, Hinweis Rechnungskorrektur) — Correct VAT hält Einstand/Einliefererbetrag per Definition fest. Ohne Flag unverändert. |
| Correct sale date | nichts zusätzlich (Einkauf folgt wie heute; RECHARGE an Gebührentag). |
| VAT-Sperre | VAT-Abzug ändert Einstand nur in Record Sale / Rechnungskorrektur (dort greift der Fingerabdruck schon). RECHARGE ändert Rechnung/Einstand nie ⇒ keine Sperrverletzung möglich. |
| Buchungsstichtag | RECHARGE-Tag < Stichtag ⇒ an den Stichtag? — Regel wie Agent (`assertMoneyDay`): Abgleich datiert auf den Gebührentag, der selbst schon geprüft ist. |

### 3.6 Primary / PC2 / Mobile / Sync
- Schreiben nur am Haus (Primary) wie alle Kommissionsfolgen; PC2 über die bestehenden Bridge-Befehle, Abgleich läuft
  am Primary in derselben Transaktion. PC2 liest Flags/Bewegungen über Sync (neue Tabellen in der Allowlist).
- Alter PC2 (< neue Version): kennt die Tabellen nicht ⇒ `SYNC_TABLE_NOT_ALLOWED` für diese Zeilen. ⇒ Wie bisher: **PC2
  muss vor Nutzung auf die neue Version** (Release-Notiz); bis dahin Flags nur am Primary setzen. Kein Feld an
  bestehenden Tabellen ⇒ keine Vergiftung der `consignments`-Zeilen.
- Recovery-Spiegel: beide Tabellen in `primary-mirror.ts`; Spiegel bucht nie neu (übernimmt Hauptbuchzeilen).
- Mobile: ohne Felder ⇒ aus. Optional Stufe 3: Checkboxen in `mobile_consignment_ui.js`.

### 3.7 Anzeige
Consignment-Detail/Liste/Einlieferer-Seite: Aufschlüsselung „Sale · VAT deducted · Card fees deducted (Anteil) ·
Consignor payout · Our commission", Bewegungsliste der Weiterbelastung (Datum, Betrag, Grund). Excel-Export optional.

### 3.8 Tests (nach `docs/ai/test-standard.md`)
- Rein: Rechenfunktion alle Modelle × Flags × Steuerart (MARGIN/VAT_10/ZERO) × Einlieferer-VAT; Fixpunkt = geschlossene
  Formel; Altfunktion bitgleich.
- Haus: Record Sale mit/ohne Flags; Teilzahlung Karte später (offen ⇒ offset; bezahlt ⇒ Guthaben); Amex+Normal gemischt;
  Zahlwegwechsel; Refund; Post-Sale Return und Cancel Sale nach Auszahlung; Mixed-Korrektur; Correct VAT abgewiesen;
  Idempotenz (zweimal abgleichen = 0); Rollback bei Fehler; Hauptbuch-Audit (Summen, keine Doppelung).
- Sync/Recovery: Schema-Pins, Spiegel, PC2-Bridge-Felder; E2E Maske Einliefern → Verkauf → spätere Kartenzahlung.
- Regression: bestehende Consignment-/Mixed-/Payout-A-Suiten unverändert grün (Altkommissionen ohne Zeile).

### 3.9 Stufen
1. Daten + Rechenkern + Maske/Bridge Flags + Record Sale VAT-Abzug + Anzeige.
2. Fee-Abgleich (RECHARGE, offset/Guthaben), Storno/Return/Korrektur-Folgen, Sync/Recovery.
3. Mobile-Checkboxen, Export, Feinschliff.

---

## 4. Berechnungsbeispiele

Annahmen: S = 1.000,000 BHD, Zeile MARGIN, Einlieferer ohne VAT, Kartengebühr 2 % (Beispielsatz; real je Marke aus
Settings), Werte gerundet auf 3 Stellen.

### 4.1 Percentage 20 %
| Fall | Einkauf (P_VAT) | Margin-VAT | Weiterbelastung | Einlieferer netto | LATAIF nach VAT+Gebühr |
|---|---|---|---|---|---|
| ohne Abzüge (heute) | 800,000 | 18,182 | 0 | 800,000 | 161,818 (bei 20 Gebühr) |
| nur VAT | 784,314 | 19,608 | 0 | 784,314 | 176,078 (bei 20 Gebühr) |
| nur Karte (voll Karte, F = 20) | 800,000 | 18,182 | 16,000 | 784,000 | 177,818 |
| beide | 784,314 | 19,608 | 16,000 | 768,314 | 192,078 = 20 % × 960,392 |

Prüfung „beide": (1000 − 19,608 − 20) × 0,8 = 768,314 ✓.

### 4.2 Cost + Split (Kost 600, Shop 50 %)
| Fall | Einkauf | Margin-VAT | Weiterbelastung | Einlieferer netto |
|---|---|---|---|---|
| ohne | 800,000 | 18,182 | 0 | 800,000 |
| nur VAT | 790,476 | 19,048 | 0 | 790,476 |
| beide, F = 20 | 790,476 | 19,048 | 10,000 | 780,476 |
| Grenzfall S = 610, beide, F = 12,2 | 604,762 | 0,476 | 4,762 (Gewinn nach VAT 9,524 < F ⇒ nur bis Kost) | 600,000 |

### 4.3 Agreed + Excess (Agreed 800)
Einkauf 800,000 in jedem Fall; Flags ohne Wirkung; VAT 18,182 und Gebühren trägt LATAIF.

### 4.4 Teilzahlung mit Karte später (Percentage 20 %, beide Flags)
1. Record Sale: Einkauf 784,314, Kunde zahlt 400 bar ⇒ keine Gebühr, W = 0.
2. Einlieferer wird voll ausgezahlt (784,314 bar).
3. Kunde zahlt Rest 600: 300 Normal (2 % = 6) + 300 Amex (Beispiel 3 % = 9) ⇒ F = 15 ⇒ W = 0,8 × 15 = 12,000.
4. Einkauf schon bezahlt ⇒ 12,000 Lieferanten-Guthaben (Einlieferer schuldet), Verrechnung mit nächster Auszahlung oder
   Rückforderung über die bestehende Guthaben-Erstattung.
   Variante: war der Einkauf noch offen ⇒ offset-Zahlung 12,000, offen 772,314.

### 4.5 Storno nach Auszahlung
- Refund 300 (Amex-Teil) mit Gebührenrückholung 9 ⇒ F = 6 ⇒ Soll W = 4,8 ⇒ Bewegung −7,2 ⇒ Guthaben aus 4.4 sinkt auf 4,8.
- Post-Sale Return des Stücks: alle RECHARGE-Bewegungen gegenbucht (Guthaben 4,8 aufgelöst), dann bestehende
  Einkaufsretoure: Einlieferer muss die erhaltenen 784,314 zurückzahlen (sofort oder offen als Lieferanten-Guthaben).
- Cancel Sale: bei ausgezahltem Einlieferer weiter gesperrt (bestehende Regel) ⇒ zuerst Rückgabe/Rückzahlung.

---

## 5. Offene fachliche Entscheidungen (Owner / Buchhalter)

| # | Frage | Empfehlung |
|---|---|---|
| E1 | Kartengebühr-Anteil des Einlieferers: **eigene Weiterbelastung** (Margin-VAT bleibt, Einstand fix) oder **Minderung des Einkaufs** (Einstand und Margin-VAT ändern sich bei jeder späteren Kartenzahlung)? Steuerliche Frage → Buchhalter. | Weiterbelastung (stabil, VAT-Sperre unberührt, wie beim Agenten) |
| E2 | Percentage: Abzüge **anteilig** (Basis mindern, Einlieferer trägt (1−r)) oder **voll** vom Einlieferer? | anteilig (wie Approval-Split) |
| E3 | Cost + Split: dürfen Abzüge die Auszahlung **unter den Kost** drücken? | nein, Boden = Kost (wie Agent: Anteil ≥ 0) |
| E4 | Margin-VAT-Zirkel: VAT nach Abzug exakt (Fixpunkt, Einstand sinkt ⇒ VAT etwas höher) akzeptiert? | ja, exakt |
| E5 | Spätere Gebühr bei schon bezahltem Einlieferer: automatisch **Guthaben** (Verrechnung) — Rückforderung bar nur auf Knopfdruck? | ja |
| E6 | Aufteilung der Gebühr auf mehrere Zeilen: nach Bruttoanteil? | ja |
| E7 | Correct VAT bei Kommissionszeile mit VAT-Abzug: abweisen (Stufe 1) oder Einliefererbetrag mitkorrigieren? | abweisen, Korrektur über Rechnungskorrektur |
| E8 | Agreed + Excess: Checkboxen ausgegraut (nicht wählbar)? | ja |
| E9 | Flags nach dem Verkauf änderbar (z. B. vergessen)? | nein in Stufe 1; später nur ADMIN über Rechnungskorrektur |
| E10 | PC2-Pflichtupdate vor erster Nutzung akzeptiert? | ja (wie bisher) |

---

## 6. Risiken
- Margin-Zirkel falsch ⇒ VAT-Doppelung: abgesichert durch Invariante „abgezogene VAT = VAT der Zeile" im Test und als
  Laufzeitprüfung vor dem Schreiben.
- RECHARGE ohne Einkauf (Altweg ohne Rechnung): nicht unterstützt — Flags nur für Verkäufe über „Record Sale".
- Mehrfache Auslöser in einer Transaktion: `runAtOuterCommit`-Schlüssel je Kommission (dedupliziert, wie Agent).
