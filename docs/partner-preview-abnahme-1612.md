# Partner-System — Preview-Abnahme (Owner, echte Maus/Tastatur)

Stand: Branch `fix/kleine-korrekturen-0136` (desktop-b1), Partner-Commits `0b05d852` … (Etappen 1–6, bc9d19b9 Übernahme, P7-Edit, Einkaufskorrekturen).
Vorbereitung: Testdaten nur im Preview (nie Produktion). Partner **P** (Link to client → Kunde **K**), Lieferant **L**, Artikel A1–A8.
Je Zeile: Aktion im Preview → erwartetes Ergebnis → PASS / FAIL / bewusste Abweichung. Nach jedem Speichern Seite neu öffnen.

| # | Bereich | Aktion | Erwartung |
|---|---|---|---|
| 1 | Einkauf LATAIF + Partner | Einkauf A1 1000 bei L, Zeile „with partner“ P 50 %, bar bezahlt | Partnerkarte: A1 „Running“, P schuldet 500 |
| 2 | Teilzahlung | Partners → A1 → Partner pays in 300 (cash) | offen −200; PARTNER ACCOUNT: Paid in 300, Cost share −500 |
| 3 | Edit (P7) | in A1 Verlauf „edit“ auf die 300 → 500, bank, anderes Datum | alte Zeile durchgestrichen, neue 500/bank; offen 0; Cash −300 zurück, Bank +500 |
| 4 | Vorfinanzierung | Einkauf A2 1000 unbezahlt, P 50 %; „Paid supplier directly“ 500; dann „Partner pre-finances more“ 200 | Einkauf A2 zeigt „PARTNER · no cash“ 500; offen A2 +200 |
| 5 | Einkaufskorrektur mit Direktzahlung | A2 Preis 1000 → 1100 | erlaubt; P schuldet 50 mehr. Preis → 400: Nein (unter Direktzahlung). Lieferantenwechsel/Storno: Nein mit Hinweis |
| 6 | Reparaturkosten | A1 eigene Reparatur 100 (Aufwandsform), ready | A1 Added costs 100, P-Anteil 50 |
| 7 | Verkauf durch LATAIF, bar | A1 an Kunde für 1500 cash, voll bezahlt → Settle sale | Gewinn 1500−1000−100 = 400, P 200; offen +700 (500 + 200) |
| 8 | Verkauf mit Karte | A3 (P 50 %) für 1200 per Karte → Settle | Kartengebühr mindert den Gewinn, P trägt die Hälfte |
| 9 | Kostenkorrektur nach Abrechnung | Einkauf A1 Preis 1000 → 900 | Gewinnkorrektur automatisch (+50 für P); Verkauf bleibt „Settled“; VAT-Sperren unverändert |
| 10 | Verkauf durch den Partner | A4 an K 1200 unbezahlt → „Partner received sale money“ 1200 | Rechnung bezahlt (kein Cash bei LATAIF); Settle → P schuldet LATAIF den Rest |
| 11 | Edit Erlös | Zeile aus 10 „edit“ → 700 | Rechnung 700 bezahlt, Rest offen; eine aktive Verbindung |
| 12 | Verlust | A5 (P 50 %, Einstand 1000) für 800 → Settle | P-Anteil −100 |
| 13 | Retoure | Verkauf aus 7 zurück (In stock) | Verkauf „Correction due“ → Correct settlement; Saldo folgt |
| 14 | Übernahme LATAIF | A6 Take over, LATAIF, Preis 1200 (Einstand 1000) | P +100 (TAKEOVER mit Preis im Verlauf) |
| 15 | Übernahme Partner, Guthaben reicht | A7: P hat 1000 vorfinanziert, Take over by P zu 600 | Rechnung an K voll gegen Konto, sofort abgerechnet; LATAIF schuldet P 200 |
| 16 | Übernahme Partner, Guthaben reicht nicht | A8: P hat 500 eingezahlt, Take over by P zu 1300 | nur 650 gegen Konto, Rechnung teilbezahlt; Rest per Karte → Settle → offen nur Kartengebühr-Anteil |
| 17 | Cancel | eine Einzahlung „reverse (entry error)“; Rechnungszahlung aus 10 entfernen | Gegenbuchung, Zeile storniert sichtbar; Partnerzeile storniert, Verbindung REVERSED |
| 18 | Partnerkonto | Partnerkarte → PARTNER ACCOUNT → Details | Kapital und Artikel getrennt; Teile ergeben Artikelstand; Total = Kapital + Artikel |
| 19 | PC2 | 3, 10, 14 am PC2 wiederholen | gleiche Wirkung wie am Primary |

Automatisch bewiesen (Node, gleiche Hausfolgen): partner-movement-edit 21/0 (inkl. PC2-Befehl), partner-joint-price 26/0, partner-takeover-price 28/0, partner-collected 28/0, partner-direct-purchase 31/0, partner-account 20/0, partner-expense-costs 73/0.
