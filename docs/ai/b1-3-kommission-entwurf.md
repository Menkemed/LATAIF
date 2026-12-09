# B1.3: Datenintegrität der Maske „Edit Consignment“ (Release B)

Stand: 09.12.2026, Branch `fix/product-edit-input-loss`. Baut auf B1 (`7de8073f`) und B1.2 (`edf761cd`, `b1-2-masken-entwurf.md`) auf. Version bleibt 0.8.130. Nicht released.

## Befund F-B12-1 (bestätigt)

`ConsignmentDetail.tsx` setzte in `useEffect(…, [consignment])` das Formular des Modals bei **jedem** Neuladen der Kommissionen zurück, auch während das Modal offen war. Dabei gingen Eingaben verloren. Auslöser waren:
- das Laden beim Öffnen (8 Loader im Mount-Effekt);
- eigene Handlungen;
- ein Hausauftrag eines anderen Geräts (`consignments.update`).

Bei einem Wechsel des Datensatzes blieb die Seite dieselbe Instanz. Das offene Modal stand danach über einer anderen Kommission.

## Fix

**`ConsignmentDetail`:**
- `useRecordDraft(consignment, editing, setForm, kommissionAlsForm, …, gesperrt)` ersetzt den Effekt.
- `openEditModal` nutzt dieselbe Abbildung (`kommissionAlsForm`).
- „Save“ ruft vor dem Schreiben `entwurf.confirmSave(form)` auf.
- Der Hinweis erscheint im Modal (`data-consignment-edit-error`).
- Eine frische Seite je Kommission (`key={id}`).

**Sperre:** Ist das Payout-Modell gesperrt (`payoutModelLock`, gebuchte Marge), gilt für `payoutModel`, `commissionRate` und `excessSplitPct` immer der Datensatz:
- eine Eingabe wird dort beim Neuladen verworfen;
- sie erscheint nie in der Konfliktrückfrage.

Eine Bestätigung kann die Sperre also nicht umgehen. Unabhängig davon entscheiden `handleSave` (`modell` nur ohne Sperre) und der Store wie bisher.

**Unverändert:**
- Speicherweg (`consignments.update`: lokal `updateConsignmentPayoutModel` → `updateConsignment`, fern mit `expectedRevision`);
- die Payout-Modelle `percent`, `consignor_fixed` und `cost_split`;
- die historische Modellbindung, Provisionen und Berechnungen;
- Eigentum, Artikelzuordnung, Auszahlungen und Verbindlichkeiten;
- der Schutz gegen Doppel- und Parallelausführung (`useSharedWrites`, `commandId`).

## Gemeinsamer Baustein, ergänzt (gilt auch für Kunde, Lieferant und Auftrag)

**Neue Funktionen in `edit-draft.ts`:**
- `locked`-Felder in `rebaseDraftUpdater` und `draftConflicts`;
- `recordChangedSince`;
- `confirmDraftSave` mit den Ergebnissen `ok`, `declined` und `stale`;
- `DRAFT_STALE_NOTICE`.

**Neu in `useRecordDraft`:** `confirmSave` und `notice`.

**Gefundene Lücke aus B1.2:** Nach „Ja“ in der Konfliktrückfrage schrieb „Save“ den Stand von seinem Klick. Änderte ein anderes Gerät während der offenen Rückfrage ein anderes Feld, wurde diese neuere Änderung still überschrieben. Am Primary prüft der lokale Weg keine Revision.

**Jetzt:** Nach der Antwort wird der Klick-Stand mit dem zuletzt gezeigten Datensatz verglichen. Hat er sich geändert, wird nichts geschrieben und ein Hinweis erscheint. Die Maske zeigt dann bereits den neuesten Stand samt Eingaben, und „Save“ fragt erneut. Bei Kunde, Lieferant und Auftrag ist das genauso verdrahtet, der Hinweis erscheint jeweils in ihrer Fehlerzeile.

## B1/B1.2-Prüfpunkte

- **Ausgangsstand, Dirty-State und Konflikterkennung:**
  - Der Ausgangsstand wird beim Eintritt ins Bearbeiten einmal gesetzt und erst beim Verlassen verworfen.
  - Eingaben gelten gegenüber diesem Stand als geändert.
  - Ein Konflikt liegt vor, wenn der Benutzer ein Feld geändert hat und zugleich `now≠was` und `now≠mine` gilt.
  - B1 (Artikel) ist unverändert: `edit-pending` 20/0, `edit-input-loss` 17/0.
- **Laufende Speicherung bei einem Wechsel des Datensatzes:**
  - `handleSave` schreibt mit `id` und Datensatz seiner eigenen Seite.
  - Nach `key`-Remount läuft die Speicherung für **ihren** Datensatz zu Ende. Rückmeldungen der alten Instanz verpuffen.
  - Belegt durch W und W2 im UI-Test: beide Datensätze bleiben in der Datenbank unverändert.
- **Kein veralteter Stand nach einer Konfliktbestätigung:** siehe oben. Belegt durch D9c (Unit) und F2b (UI, alle 4 Masken).
- **B1 (Artikel):** Hier gibt es keine Bestätigung. Bei einem Konflikt wird abgelehnt und auf dem neuen Stand weitergemacht (Konflikt-Rückweg/Galerie-Baseline). Damit hat B1 keine Rückfrage, nach der ein veralteter Stand geschrieben werden könnte.
- **`r7b/pp12-images` (2 Fehler, PROFIL):**
  - Die Fehler sind auf dem unveränderten `origin/main` `e0ef676d` reproduziert, 56/2 in einem frischen, abgekoppelten Worktree.
  - Ursache: Die Prüfungen pinnen den Wortlaut von `ImageUpload.tsx` vor dem Repairs-Zuschnitt (`6b1f8288`, v0.8.129). Seitdem läuft `captureImage` über den Zuschnittweg, und die Schleife zählt `unreadable` in anderer Form.
  - Das ist ein veralteter Pin, kein Produktfehler.
  - Nicht behoben, Test nicht abgeschwächt: Das ist eine eigene Entscheidung.

## Nachweise

**Unit:** `test/forms/edit-draft.test.ts` **45/0**. Neu:

| Nr. | Was geprüft wird |
|---|---|
| D8a | Kommission: schnelle Eingaben bleiben, ein neuer Agreed Price kommt an |
| D8b | gesperrtes Modell: der Datensatz gewinnt |
| D8c | gesperrtes Feld nie in der Rückfrage, mit Gegenprobe |
| D9a–e | „Nein“; „Ja“; erneut geändert → `stale`; ohne Konflikt keine Rückfrage; Neuladen ohne andere Werte ist keine Änderung |
| V1–V4 | Verdrahtung Kommission |
| V3b | Hinweis für alle 4 Masken |
| V7 | Hook |

**Nachbartests:** 45 Testdateien, die die Masken oder den Baustein berühren, dazu `edit-input-loss` und `edit-pending`. Alle grün außer `pp12-images` (Baseline, siehe oben). TS-Gate 0.

**UI:** `test/e2e/edit-form-draft-pc2.e2e.mjs` **68/0**. Zwei echte, isolierte Apps (Test-Primary und Test-Client als zweites Gerät), echte Maus und Tastatur. Je Maske (Kunde, Lieferant, Auftrag, Kommission):

| Nr. | Szenario |
|---|---|
| F1 | sofort tippen + Hintergrund-Änderung |
| F2 | dasselbe Feld, „Nein“ / „Ja“ |
| F2b | „Ja“ nach erneuter Änderung |
| F3 | Abbrechen und neu öffnen |

Dazu:
- W: Wechsel zwischen Kunden;
- W2: Wechsel zwischen Kommissionen;
- Kommission: Modell, Status, Einlieferer und Artikel unverändert;
- ISOLATION: Test-DB-Pfad, Sync-Ziel `127.0.0.1:3011`, die Laufmarke 0-mal in Produktion, Produktions-Changelog unverändert, Produktions-App unberührt.

**Negativkontrolle UI (Primary aus dem B1.2-Stand, `B13_ALT=1`), 61/0 Erwartungen erfüllt:**
- Kommission F1-NEG: die Eingabe ist weg.
- W2-NEG: das Modal steht über der anderen Kommission.
- Kunde, Lieferant und Auftrag F2b-NEG: nach „Ja“ wird ohne erneute Prüfung geschrieben.

## Offen

- Der echte PC2 bleibt bis zu seinem Update aus. Die Hintergrund-Änderungen im UI-Test kommen vom Test-Client.
- `pp12-images`: Den veralteten Pin aktualisieren? Das ist eine Owner-Entscheidung.
- Aus `altfoto-umstellung-runbook.md` weiter offen:
  - 2: Herkunftsfilter;
  - 4: 57 Medienobjekte ohne Datei;
  - 5: PC2-Update.
