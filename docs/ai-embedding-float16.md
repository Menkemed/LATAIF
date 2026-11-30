# KI-Embeddings als Float16 (AI-OPT Phase 2)

## Format

- Spalte bleibt `products.image_embedding` (keine Schemaänderung, keine zweite Spalte, keine Doppelspeicherung).
- **Neu geschrieben:** BLOB = 4 Byte Kopf `45 31 36 01` („E16“, Version 1) + je Dimension ein IEEE-754-Halbwert (little-endian). 1536 Dimensionen = **3.076 Byte** (vorher ≈ 29.400 Byte JSON-Text).
- **Gelesen:** BLOB **und** bisheriger JSON-Text (Übergang). Leer, falscher Kopf, ungerade Länge, NaN/Unendlich, kaputtes JSON → *fehlend* (nie als Vektor benutzt).
- Eine Stelle: `src/core/ai/embedding-codec.ts` (App, Werkzeug, Tests). Modelle, Prompts, `image_hash`-Schlüssel, Schwellen unverändert.
- Nie im Audit (Beschreibung statt Bytes), nie im Änderungsprotokoll, nie in der PC2-Artikelliste.

## Bestand umstellen (nur mit Owner-Freigabe)

Werkzeug `scripts/maint/embedding-f16.mjs` — App **geschlossen** (kein `-wal`/`-journal`):

1. Vollsicherung E: + F: (`manuelle-sicherung.mjs sichern … --name <datum>_vor-f16`), `pruefen` je 0 Abweichungen.
2. `node scripts/maint/embedding-f16.mjs pruefen --db <Datenort>/lataif.db`
3. `node scripts/maint/embedding-f16.mjs umstellen --db <Datenort>/lataif.db --bestaetigen lataif.db --verdichten --produktiv-freigabe`
   - eine Transaktion; jede Zeile vor dem Schreiben geprüft (Rückleseabweichung ≤ 1e-3, gemessen 0); nur wenn der alte Wert noch dasteht; Fehler → ROLLBACK, Datei unverändert.
   - nur diese Spalte (kein `updated_at`, kein Protokoll, kein Audit); wiederholbar (zweiter Lauf: 0 Änderungen).
   - `--verdichten` = VACUUM: gibt die frei gewordenen Seiten zurück (erst dann wird die Datei kleiner).
4. App starten, kurz prüfen, schließen.

Ohne Umstellung schreibt die App neue Embeddings ohnehin als Float16; der Bestand bleibt JSON, bis umgestellt wird (beide lesbar).

## Rückweg / Downgrade

- **Mit Sicherung:** die Sicherung von vor der Umstellung zurückspielen (`zurueckspielen`).
- **Ohne Sicherung:** `node scripts/maint/embedding-f16.mjs zurueck --db … --bestaetigen lataif.db [--produktiv-freigabe]` schreibt alle Float16-Werte wieder als JSON (wertgleich; auf der Produktionskopie 497/497 textgleich mit dem Original).
- **Warum vor einem Downgrade nötig:** v0.8.116 liest das BLOB nicht. Beim Start rechnet es dadurch nichts neu (der Start-Abgleich sucht nur leere Felder), aber Foto-Ähnlichkeit/Scan sehen keine Embeddings, und „Backfill“ würde alle neu berechnen (kostenpflichtig).
- PC2 v0.8.101 ist nicht betroffen (bekommt keine Embeddings).
