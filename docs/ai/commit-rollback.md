# Gescheitertes COMMIT und ROLLBACK im Hauptbuch

Owner-Freigabe 22.12.2026 · umgesetzt auf `release/v0.8.144` · gilt für `src/core/ledger/posting.ts`

## Die Lücke (bis v0.8.143)

- Lehnt SQLite ein COMMIT ab, bleibt die Transaktion offen.
- Der Tiefenzähler stand da schon auf 0. `rollbackLedgerTransaction()` des Aufrufers nahm deshalb nichts mehr zurück.
- Die nächste einfache Änderung hängte sich an, meldete Erfolg und verschwand beim nächsten Speichern (`export()` beendet die offene Transaktion still).
- Ein gescheitertes ROLLBACK wurde nur protokolliert, die Sperre aus `transaction-health.ts` griff nicht.

## Die Regel

| Fall | Verhalten |
|---|---|
| COMMIT scheitert | Zähler zurücksetzen, eigene Transaktion zurückrollen, ursprünglichen Fehler weiterreichen |
| SQLite hat beim Fehler schon selbst zurückgerollt | nichts weiter nötig, keine Sperre |
| ROLLBACK scheitert aus anderem Grund | Sperre bis zum Neustart (`markTransactionUnhealthy`) |
| COMMIT findet keine Transaktion mehr | sie endete mittendrin, Späteres steht ohne Klammer da: Sperre bis zum Neustart |

- Alle Rücknahmen in `posting.ts` gehen über `rollbackOwnSql()`. Aufrufen darf sie nur, wer das BEGIN gesetzt hat. Innere Ebenen und fremde Transaktionen bleiben unberührt.
- Gesperrt sind Schreiben, Speichern, Warteschlange, Sync und PC2-Aufträge. Ein Neustart lädt den letzten gespeicherten Stand.
- Die Sperre gilt auch für ein schon vorgemerktes Speichern (`database.ts`, `isReady`) und für vorbereitete Schreibbefehle, geprüft bei jedem Ausführen (`write-guard.ts`). Beides war bis v0.8.143 offen.
- Es gibt keine automatische Wiederholung.

## Nachweis

- `test/p1a/commit-rollback.test.ts`: Kern, echte und gestellte Fehler getrennt benannt (`ECHT` / `GESTELLT`).
- `test/agent-share/combined-save-failure.test.ts`, Abschnitt H: Sammelrechnung, Korrektur, Zahlung, Einzelrechnung, PC2-Auftrag, Sync, Neustart.

Echt heißt: SQLite lehnt das COMMIT wegen einer aufgeschobenen Fremdschlüssel-Prüfung selbst ab. LATAIF schaltet diese Prüfung in der Produktion nicht ein; sie dient hier nur als reproduzierbarer Auslöser.

## Nicht Teil dieser Änderung

- Eigene Transaktionen außerhalb von `posting.ts` (Medien, Bildmigration, Sync-Anwendung, `operations/service.ts`) rollen nach einem COMMIT-Fehler bereits selbst zurück. Scheitert dort auch das ROLLBACK, wird aber nicht gesperrt.
- Bucht ein Weg ohne Klammer, wird die Hauptbuch-Nummer vor dem BEGIN gezogen. Scheitert er, bleibt eine Nummernlücke. Bestand schon in v0.8.143.
