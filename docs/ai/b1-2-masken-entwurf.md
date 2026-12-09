# B1.2: Datenintegrität der Bearbeitungsmasken (Release B)

Stand: 09.12.2026. Branch `fix/product-edit-input-loss`. Dieser Schritt baut auf B1 (`7de8073f`, `b1-artikelmaske-eingabeverlust.md`) auf. Version bleibt 0.8.130. Nicht released, nicht installiert.

## B1 abschließend geprüft

- **Updater:** Ausgangsstand (`basis`), `imagesDirty`/`draftSeeded`, Konfliktliste und Zweitklick bleiben unverändert. Der Updater ersetzt nur die Quelle der Eingaben (neuester Stand statt Schnappschuss). Belegt durch `edit-pending` 20/0 und `edit-input-loss` 17/0.
- **`key={id}` und laufendes Speichern:** `handleSave` schreibt mit der `id` seiner eigenen Seite. Nach einem Wechsel läuft die Speicherung für **ihren** Artikel zu Ende. Rückmeldungen an die Oberfläche sperrt der bestehende Wächter `mountedRef`/`idRef`. Nichts wird verworfen oder einem anderen Artikel zugeordnet.
- **Isolation:** Ab B1.2 prüft der UI-Test die Isolation inhaltlich statt über Änderungszeiten:
  - Pfad der Test-Datenbank (`com.lataif.app.e2e`);
  - Sync-Ziel des Test-Clients `127.0.0.1:3011`;
  - eine eindeutige Laufmarke, die im Test-Changelog steht, aber 0-mal in Primary und Server der Produktion;
  - keine Test-IDs in der Produktion;
  - die Produktions-App ist unberührt.

  Im Lauf blieben die Changelogs der Produktion unverändert (Primary 7610, Server 7667).

## Formular-Audit

| Maske | Initialisierung / Neuladen | Befund |
|---|---|---|
| CustomerDetail | `useEffect(setForm({...customer}), [customer])` | **bestätigt**, Fix |
| SupplierDetail | `useEffect(setForm({...supplier, cprImage: undefined}), [supplier])` | **bestätigt**, Fix |
| OrderDetail | `useEffect(setForm({...order}), [order])` | **bestätigt**, Fix |
| ConsignmentDetail (Modal „Edit Consignment“) | `useEffect(setForm(...consignment), [consignment])`, ohne Prüfung auf `editing` | **bestätigt, behoben in B1.3** (F-B12-1, `b1-3-kommission-entwurf.md`) |
| InvoiceCreate (Bearbeiten) | einmalig über `hydrated` | geschützt |
| PurchaseEdit | einmalig je Einkauf über `startedFor` | geschützt |
| RepairDetail | `shouldAdoptRecord(record, adopted, editing)` (`core/data/form-sync.ts`) | geschützt |
| TransferDetail, EmployeeDetail | kein Zurücksetzen per Effekt | unauffällig |

**Bestätigter Aufrufweg:** Der Laden liefert bei **jedem** Neuladen frische Objekte, also eine neue Referenz. Auslöser sind:
- das Laden beim Öffnen der Seite (`loadCustomers()` u. a.);
- eigene Handlungen auf der Seite;
- ein Hausauftrag eines anderen Geräts (PC2), den der Primary ausführt und danach neu liest.

Dadurch lief der Effekt und setzte die offene Maske komplett zurück. Belegt durch den UI-Test (Negativkontrolle unten).

Beim Kunden setzte derselbe Effekt außerdem ein frisch gewähltes Ausweisbild zurück (`setIdPhoto(undefined)`).

## Fix

**Neue Bausteine:**
- `src/core/forms/edit-draft.ts`: dieselbe Regel wie B1, allgemein.
  - `draftEdits` liefert die Eingaben gegenüber dem Ausgangsstand.
  - `rebaseDraftUpdater` legt die aktuellen Daten zugrunde und die Eingaben darüber, als Updater auf dem neuesten Stand.
  - `draftConflicts` meldet Felder, die der Benutzer geändert hat und die zugleich woanders geändert wurden.
  - `draftConflictQuestion` baut die Rückfrage.
- `src/core/forms/useRecordDraft.ts`: ersetzt den Rücksetz-Effekt. Außerhalb des Bearbeitens übernimmt die Maske den Datensatz wie bisher. Beim Bearbeiten wird der Ausgangsstand einmal gemerkt, danach wird auf dem neuesten Stand neu aufgesetzt.

**Verdrahtung in CustomerDetail, SupplierDetail und OrderDetail:**
- `useRecordDraft`;
- vor „Save“ eine ausdrückliche Rückfrage, wenn dasselbe Feld inzwischen woanders geändert wurde. „Nein“ speichert nichts, nie still überschreiben;
- eine frische Seite je Datensatz (`key={id}`, wie B1).

**Besonderheiten:**
- Beim Lieferanten ist `cprImage` strikt: `null` heißt „Dokument entfernen“ und `undefined` „unverändert“. Sonst ginge der Entfernen-Wunsch beim Neuladen verloren.
- Beim Kunden wird der Bildwunsch nur außerhalb des Bearbeitens zurückgesetzt.

**Unverändert:**
- Speicherwege (`saveCustomerUpdate`, `saveSupplierUpdate`, `updateOrderOnPrimary`/`orderEditBody`);
- Validierung, VAT-Sperre (`assertCustomerVatIdentityUnchanged`) und Fassungsprüfung (`expectedRevision`);
- Zahlungs-, Lager- und Buchhaltungsverträge.

Die Speicherwege vergleichen gegen den aktuellen Datensatz; dank Rebase enthält das Formular nur noch die echten Eingaben als Abweichung.

## Nachweise

**Unit:** `test/forms/edit-draft.test.ts` 28/0.

| Nr. | Was geprüft wird |
|---|---|
| D1a | belegt die Ursache: Das alte Neuladen verwirft die Eingabe |
| D1–D7 | sofortige Eingabe; schnelle Änderungen; Hintergrund-Änderung anderer Felder (Fassung und Stand kommen an); gleiches Feld (Konflikt mit beiden Werten, Rückfragetext); ohne Eingabe vollständig frisch; geleerte Felder; Lieferant `cprImage` strikt mit Gegenprobe |
| V1–V6 | Verdrahtung je Seite: Hook, altes Zurücksetzen entfernt, Rückfrage, `key=id` |

**Negativkontrolle Unit:** Auf dem B1-Stand bricht der Test ab (Modul fehlt). Mit nur den neuen Bausteinen schlagen 12 Verdrahtungsprüfungen fehl.

**Nachbartests:** 36 Testdateien, die die drei Seiten berühren, dazu `edit-input-loss` und `edit-pending`, alle grün. Einzige Ausnahme ist `r7b/pp12-images`: 2 Fehler (PROFIL), schon auf dem B1-Stand vorhanden, ohne Bezug zu diesem Schritt. TS-Gate grün.

**UI:** Zwei echte isolierte Apps (Test-Primary und Test-Client als zweites Gerät), echte Maus und Tastatur. `test/e2e/edit-form-draft-pc2.e2e.mjs` **48/0**.

| Nr. | Szenario |
|---|---|
| F1 | sofort tippen; das zweite Gerät ändert ein anderes Feld; die Eingabe bleibt, die Änderung ist sichtbar; „Save“ speichert beides, ohne Rückfrage |
| F2 | das zweite Gerät ändert dasselbe Feld; „Save“ fragt und nennt beide Werte; „Nein“ speichert nichts, „Ja“ speichert ausdrücklich |
| F3 | Abbrechen und neu öffnen zeigt den gespeicherten Stand |
| W | Datensatzwechsel per Zurück |
| ISOLATION | siehe oben |

Jeweils für Kunde, Lieferant und Auftrag.

**Negativkontrolle UI:** Primary aus dem B1-Stand, `B12_ALT=1 LATAIF_E2E_MIXED_VERSION=1`, 39/0 Erwartungen erfüllt:
- Bei allen drei Masken ist die Eingabe nach der Hintergrund-Änderung weg (F1-NEG).
- Nach Zurück steht die Maske von Kunde 2 über Kunde 1 (W-NEG).

## Offene Findings

- **F-B12-1 ConsignmentDetail:** Das Modal „Edit Consignment“ wird bei jedem Neuladen der Consignments zurückgesetzt, auch während es offen ist. Mechanismus wie oben. **Behoben in B1.3** (`b1-3-kommission-entwurf.md`). Dort ist auch die Lücke geschlossen, dass nach „Ja“ der Klick-Stand geschrieben wurde.
- **Grenze des Nachweises:** Die Hintergrund-Änderung im UI-Test kommt vom Test-Client. Der echte PC2 bleibt bis zu seinem Update aus.
- Weiter offen aus `altfoto-umstellung-runbook.md`:
  - 2: allgemeiner Herkunftsfilter;
  - 4: 57 Medienobjekte ohne Datei;
  - 5: PC2-Update.
