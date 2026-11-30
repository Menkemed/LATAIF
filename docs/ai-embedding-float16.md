# KI-Embeddings als Float16 (AI-OPT Phase 2, ab v0.8.117)

## Format

- Spalte bleibt `products.image_embedding` (keine Schemaänderung, keine zweite Spalte, keine Doppelspeicherung).
- **Neu geschrieben:** BLOB = 4 Byte Kopf `45 31 36 01` („E16", Version 1) + je Dimension ein IEEE-754-Halbwert (little-endian). 1536 Dimensionen = **3.076 Byte** (vorher ≈ 29.400 Byte JSON-Text).
- **Gelesen:** BLOB **und** bisheriger JSON-Text (Übergang). Leer, falscher Kopf, ungerade Länge, NaN/Unendlich, kaputtes JSON → *fehlend* (nie als Vektor benutzt).
- Eine Stelle: `src/core/ai/embedding-codec.ts` (App, Werkzeug, Tests). Eingebaute Float16-Routine, wo vorhanden; sonst eine eigene, die nachweislich bitgleich rundet (alle Gleichstände geprüft).
- Modelle, Prompts, `image_hash`-Schlüssel, Schwellen unverändert. Nie im Audit (Beschreibung statt Bytes), nie im Änderungsprotokoll, nie in der PC2-Artikelliste.

## Werkzeug

`scripts/maint/embedding-f16.mjs` (Version „embedding-f16 2 (LATAIF v0.8.117)", steht in jeder Ausgabe). Ausführen aus dem Repo-Stand des Release-Tags `v0.8.117` (das Werkzeug liest `src/core/ai/embedding-codec.ts` desselben Stands). Prüfsummen beider Dateien stehen in `release-staging/v0.8.117/TOOLS-SHA256SUMS.txt`.

- `pruefen --db <lataif.db>` — nur lesen: Zählung je Format, Bytes.
- `umstellen --db <lataif.db> --bestaetigen lataif.db [--produktiv-freigabe]` — JSON → Float16, immer mit Verdichten.
- `zurueck --db <lataif.db> --bestaetigen lataif.db [--produktiv-freigabe]` — Float16 → JSON.
- Ohne `--produktiv-freigabe` wird `E:\LATAIF\Data` verweigert; mit der Freigabe zusätzlich: keine `lataif.exe` darf laufen, kein `-wal`/`-journal`.

**Dateisicherheit:** Die Datenbankdatei wird nie an Ort und Stelle verändert. Umgestellt, verdichtet und geprüft wird eine Arbeitskopie (`.f16-arbeit`; Transaktion mit `synchronous=FULL`); geprüft werden `integrity_check`, alle anderen Tabellen/Spalten (Fingerabdruck), jeder Vektor (wertgleich) und die Formatzählung. Dann: Kopie auf die Platte (fsync), Original byte-gleich als `lataif.db.vor-f16-<zeit>` daneben (fsync, Prüfsumme verglichen), danach **ein** atomarer Tausch (`rename`). Absturz, Stromausfall oder Schreibfehler an jeder Stelle davor: `lataif.db` ist byte-gleich die alte Datei; ein Rest `.f16-arbeit` wird beim nächsten Lauf verworfen. Keine KI-Anfrage (das Werkzeug kennt weder Schlüssel noch Netz).

## Produktiver Ablauf (nur nach eigener Owner-Freigabe)

1. v0.8.117 ist am Primary installiert und einmal gestartet/geschlossen (Nachprüfung wie üblich).
2. Handy: keine Eingabe, alle Uploads verarbeitet (`handy`-Prüfung: claim 0, retry 0). PC2: „Unresolved saves" geklärt, PC2 geschlossen.
3. Primary vollständig schließen; prüfen: keine `lataif.exe`, kein `-wal`/`-journal` im Datenordner.
4. Vollsicherung `<datum>_vor-f16` auf E: und F: (`manuelle-sicherung.mjs sichern`), `pruefen` je 0 Abweichungen, Rückspielprobe.
5. `pruefen` auf `E:\LATAIF\Data\lataif.db` — Zahlen und Dateigröße notieren.
6. `umstellen … --bestaetigen lataif.db --produktiv-freigabe` — Ausgabe aufbewahren (geändert, maxAbweichung, Integrität, andere Daten gleich, Vektoren gleich, Größe vorher/nachher, Name der Originalkopie, beide SHA-256).
7. `pruefen` erneut: alle Embeddings `f16`, `json` 0, `invalid` unverändert; Start-Abgleich-Bedingung (`image_embedding IS NULL OR = ''`) wie vorher.
8. Erststart durch den Owner, ohne Backfill/Scan zu klicken. Erwartet: keine KI-Anfrage (alle Embeddings gültig; `ai-usage.json` unverändert). Danach schließen; Nachprüfung (nur `categories.updated_at`).
9. Nach einigen Tagen ohne Befund: `lataif.db.vor-f16-<zeit>` darf weg (die Vollsicherung bleibt).

## Rückweg

- **Problem direkt nach der Umstellung (App noch nicht benutzt):** App schließen, `lataif.db` durch `lataif.db.vor-f16-<zeit>` ersetzen — oder die Vollsicherung `<datum>_vor-f16` zurückspielen.
- **Später, Daten seit der Umstellung behalten, weiter mit v0.8.117:** nichts zu tun — v0.8.117 liest beide Formate.
- **Downgrade auf v0.8.116 (Daten seit der Umstellung behalten):** zuerst bei geschlossener App `zurueck … --produktiv-freigabe` (schreibt alle Float16 wertgleich als JSON; auf der Produktionskopie 497/497 textgleich mit dem Original), dann v0.8.116 installieren.
- **Ohne diesen Schritt ein Downgrade:** v0.8.116 liest das BLOB nicht. Es rechnet beim Start nichts neu (sein Start-Abgleich sucht nur leere Felder), aber Foto-Ähnlichkeit und Duplikat-Scan sehen keine Embeddings, und „Backfill Embeddings" würde **alle** neu berechnen (kostenpflichtig). Deshalb vor einem Downgrade immer `zurueck` oder die Sicherung.
- Neue Embeddings, die v0.8.117 seit der Installation geschrieben hat, sind schon Float16 — auch sie wandelt `zurueck` um.
- PC2 v0.8.101 ist in keinem Fall betroffen (bekommt keine Embeddings).
