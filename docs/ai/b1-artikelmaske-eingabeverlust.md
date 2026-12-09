# B1: Eingabeverlust in der Artikelmaske (Release B)

Stand: 09.12.2026. Branch `fix/product-edit-input-loss` auf `origin/main` `e0ef676d` (v0.8.130). Version bleibt 0.8.130. Nicht released, nicht installiert.

Herkunft: offener Befund 1 aus `altfoto-umstellung-runbook.md`. In der Generalprobe vom 08.12. verwarf die Artikelmaske eine Notiz, die direkt nach dem Öffnen getippt wurde.

## Ursache 1: Neu-Aufsetzen mit einem veralteten Schnappschuss

Betroffen ist `src/pages/watches/ProductDetail.tsx`, der Effekt mit den Abhängigkeiten `[product, editing, draftSeeded]` (Konflikt-Rückweg).

**Was der Effekt tut:** Er setzt die offene Maske neu auf, sobald sich Artikel, Edit-Modus oder `draftSeeded` ändern. Dazu
1. liest er die Eingaben aus `formRef.current` und `attrsRef.current`, also aus dem Stand des **letzten Renders**;
2. legt sie über die frischen Artikeldaten;
3. schreibt das Ergebnis per `setForm(f => ({ ...neu.form, … }))` und `setFormAttrs(neu.attrs)`. Den neuesten Stand `f` ignoriert er dabei bis auf die Bilder.

**Ablauf beim Fehler:**
1. Nach dem Öffnen löst sich die Galerie auf. Der Seed-Effekt setzt `draftSeeded = true`.
2. Weil das aus einem passiven Effekt heraus geschieht, läuft der Commit nicht synchron. Der Effekt oben wird erst nachgeholt.
3. Kommt in genau diesem Fenster eine Eingabe, reiht React sie ein und führt vorher den ausstehenden Effekt aus.
4. Der Schnappschuss kennt die Eingabe nicht, und der Updater des Effekts überschreibt sie.

Die Zeit „kurz nach dem Öffnen“ ist also das Fenster, in dem die Galerie fertig lädt.

**Betroffene Felder:** alle Felder der Maske, die über `EDIT_PENDING_FIELDS` laufen, und alle Merkmale (Attribute):
- Kategorie, Marke, Name, SKU, Zustand, Lieferumfang, Lagerort;
- Einkaufsdatum, Einkaufs-, Verkaufs-, Mindest- und Höchstpreis;
- Steuerart, Lieferant, Bezugsquelle, Bezahlt-aus, Notizen.

Die Bilder sind nicht betroffen; sie hatten schon ihre eigene Regel.

Derselbe Effekt läuft auch, wenn der Artikel im Hintergrund neu lädt. Über den Store kommt das synchron, deshalb ist das Fenster dort praktisch geschlossen.

## Ursache 2: Artikelwechsel bei offener Maske

`/collection/:id` behält dieselbe Seiteninstanz, wenn nur die id wechselt. Das passiert bei Zurück/Vor, beim Klick auf eine Varianten-Zeile und im Sync-Duplikat-Dialog.

Dabei liefen vom alten Artikel mit:
- `editing`,
- der Ausgangsstand (`basis`),
- der Entwurf,
- `draftSeeded` und `imagesDirty`.

Folge: Die Maske des einen Artikels stand offen über einem anderen, und Speichern hätte den Entwurf auf den falschen Artikel geschrieben.

## Fix

1. **Updater auf dem neuesten Stand.** Neu in `src/core/products/edit-pending.ts`: `rebaseFormUpdater(fresh, basis)` und `rebaseAttrsUpdater(freshAttrs, basis)`. Beide rechnen die Eingaben als React-Updater aus dem **neuesten** Stand (`f` bzw. `a`), nicht aus dem Render-Schnappschuss. In ProductDetail nutzen `setForm` und `setFormAttrs` sie.
   - Unberührte Felder kommen weiter frisch vom Artikel.
   - Die Bildregel (`images: draftSeeded ? f.images : product.images`) bleibt unverändert.
   - `formRef` dient nur noch dem Konflikt-Hinweis und dem Zweitklick-Vertrag, und nur nach einem neuen Artikelstand. Der kommt über den Store synchron, dann ist der Schnappschuss aktuell.
2. **Eine Seite je Artikel.** `ProductDetail` rendert `ProductDetailPage` mit `key={id}`. Jeder Artikel ist eine frische Seite mit eigener Maske, eigenem Ausgangsstand und eigenem Mediastatus.

Unverändert bleiben:
- Validierung und Speicherwege (Text, Medien, PC2-Standprüfung);
- Konflikt-Rückweg, Zweitklick und Sync-Verträge;
- Galerie- und Media-Logik.

Es gibt keine Wartezeit, kein Timeout und keine abgeschaltete Aktualisierung.

## Nachweise

**Unit (Reihenfolge der React-Warteschlange nachgestellt):** `test/product-models/edit-input-loss.test.ts` 17/0.

| Nr. | Was geprüft wird |
|---|---|
| U1a | belegt die Ursache: Der alte Ablauf verwirft die eingereihte Eingabe |
| U1b–U8 | sofortige Eingabe, verzögertes Laden, mehrere schnelle Änderungen, Hintergrund-Aktualisierung, gleiches Feld anderswo geändert, frische Initialisierung, Merkmale, Bilder |
| V1–V7 | Verdrahtung in ProductDetail einschließlich `key=id` |

**Negativkontrolle Unit:** Auf dem alten Stand bricht der Test ab (`rebaseFormUpdater` fehlt). Mit nur dem neuen Helfer und der alten Seite schlagen V1–V4, V6 und V7 fehl.

**Nachbartests, alle grün:**
- `edit-pending` 20/0; dort ist der Verdrahtungs-Pin W5 auf die Updater nachgezogen;
- `model-photos`, `product-models`, `variant-create`;
- `media-edit-preserve` (3 Dateien), `media04a3b2c2r1`;
- `ai-edit-merge`, `category-reconciliation`, `field-contract`, `list-nav`, `client-masterdata-ui`, `f9`.

TS-Gate `tsconfig.app.json` grün.

**UI in der isolierten E2E-App** (`test/e2e/product-edit-input-loss-ui.e2e.mjs`, echte Maus und Tastatur, Port 3011, Produktion unberührt):

| Nr. | Szenario |
|---|---|
| R1 | deterministisch: Eingabe genau zwischen dem Commit „Galerie fertig“ und seinem Effekt (E2E-Seed-Haken und MutationObserver) |
| R2 | sofort getippt, gespeichert, neu geöffnet |
| R3 | drei schnelle Änderungen |
| R4 | Abbrechen und neu öffnen |
| R5 | Artikelwechsel per Zurück bei offener Maske |
| R6 | Galerie, Generationen und Dateien unverändert, keine eingebetteten Bilder |
| R7 | nach dem Abgleich unverändert |

**Negativkontrolle UI** (`B1_ALT=1`, Build des alten Stands), 30/30 Erwartungen erfüllt:
- R1: Die Eingabe ist verloren, gespeichert wird eine leere Notiz.
- R5: Nach Zurück steht die Maske von Artikel 2 mit dessen Entwurf („nur fuer Artikel 2“) offen über Artikel 1.

## Weitere Formulare mit verwandtem Muster (Befunde, nicht Teil dieses Fixes)

In diesen Detailseiten setzt ein Effekt das Formular bei **jeder** neuen Store-Instanz komplett zurück, ohne Schutz offener Eingaben:
- `CustomerDetail.tsx`, `useEffect(… setForm({ ...customer }) …, [customer])`;
- `OrderDetail.tsx`, `setForm({ ...order })`;
- `SupplierDetail.tsx`, `setForm({ ...supplier, cprImage: undefined })`.

Ein Neuladen während der Bearbeitung (Abgleich, eine andere Seite speichert) verwirft dort ungespeicherte Eingaben. Das ist ein anderer Mechanismus als hier (kompletter Reset statt veraltetem Schnappschuss) und gehört in einen eigenen Schritt.

**Erledigt in B1.2** (`b1-2-masken-entwurf.md`): Kunde, Lieferant und Auftrag. ConsignmentDetail ist in B1.3 erledigt (`b1-3-kommission-entwurf.md`).

## Offen

- Die Hintergrund-Aktualisierung durch einen echten zweiten Rechner ist nur als Unit-Fall (U4, U5) belegt. In der UI ist der Hintergrund-Commit durch das Fertigladen der Galerie (R1) belegt.
- Weiter offene Befunde aus `altfoto-umstellung-runbook.md`:
  - 2: allgemeiner Herkunftsfilter beim Abgleich;
  - 4: 57 Medienobjekte ohne Datei;
  - 5: PC2-Update.
