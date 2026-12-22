# Vormerkungen für die gemeinsame Release-Prüfung (nächster Build nach v0.8.138)

Stand 17.12.2026, Zweig `fix/kleine-korrekturen-0136`. Diese Punkte brauchen einen echten Build; im Code und in gezielten Tests sind sie bereits nachgewiesen.

> **ERLEDIGT 17.12. (Release-Prüfung v0.8.139):** alle Punkte am gemeinsamen E2E-Build `d3ff3426` nachgewiesen —
> E2E `repair-attrs-stones` (T1–T4, S1–S5), `cargo test` mobile_field_schema 28/0. Einzelheiten und offener Rest
> (einmal am echten Telefon nach der Installation): `docs/ai/release-v0139.md`.

## Repair Desktop/Mobile (a1e5b8b4 + Nachtrag)

Die Mobile-Seite ist in die App eingebaut (`mobile_page.rs`: `concat!` + `include_str!`). Die neuen Mobile-Felder sind erst nach dem Build auf dem Telefon.

Nachweis am gebauten Primary mit einem echten Telefon:

1. **Übertragungsweg:**
   - Die /mobile-Seite enthält `window.__MOBILE_FIELD_SCHEMA__.repairFields`.
   - New Repair zeigt mit vorgewähltem Watch die Felder Dial, Bezel, Material, Karat (nur bei Gold), Strap und Year.
   - Code-Nachweis: das JSON wird wörtlich eingebettet und von `mod.rs` als `Html(MOBILE_HTML)` ausgeliefert. Der Rust-Validator (`SchemaFile`) hat kein `deny_unknown_fields`.
2. **Mobile → Desktop:** Watch-Reparatur am Telefon mit Dial/Bezel/Material anlegen. Der Desktop zeigt die Werte in Repair Detail.
3. **Mobile Edit:**
   - Ein Merkmal am Telefon ändern. Andere und nicht angezeigte Merkmale bleiben, die Item Description bleibt.
   - Bei einer gespeicherten Steinliste sind die Merkmalsfelder am Telefon gesperrt. Es reisen keine Merkmale, die Steine bleiben.
4. **Kategorie-Wechsel:** Am Telefon Gold → Watch wechseln. Gespeichert sind danach nur die Watch-Merkmale, keine Reste der alten Kategorie.
5. **Einmal-Prüfung:** `cargo test` für `mobile_field_schema` (Schema-JSON mit `repairFields` lädt).

Gezielte Tests ohne Build, alle grün:

| Test | Ergebnis |
|---|---|
| `test/repair-mobile-parity/repair-mobile-parity.test.ts` | 19/0 |
| `test/preg5/mobile-repair-page.e2e.mjs` (echter Browser, Testserver) | 66/0 |
| `test/preg5/mobile-repair-ui.test.ts` | 121/0 |
| `test/preg5/mobile-repair.test.ts` | 152/0 |
| `test/mobile-fields/field-schema.test.ts` | 112/0 |

## Repair mit Steinliste (INVALID_ITEM_ATTRIBUTES behoben, Nachtrag 17.12.)

Der Reparatur-Kern nimmt die Steinliste jetzt an. Das gilt nur unter `stones` und nur bei Gold-Diamond Jewellery. Geprüft wird mit derselben Steinregel wie beim Artikel (`normalizeStoneAttributes`). Jedes andere nicht flache Merkmal bleibt verboten. Die Bridge (zweiter Rechner und Telefon) lässt nur `stones` als Liste von Zeilen durch. Die Mobile-Sperre aus 04e56cea ist aufgehoben: Das Telefon schickt die gespeicherte Steinliste unverändert zurück und bietet sie nicht zur Bearbeitung an.

Nachweis am gebauten Primary und PC2 (nach dem PC2-Update):

1. **Primary:** Gold-Diamond Repair mit 2 Steinzeilen anlegen, speichern, erneut öffnen, Steine ändern und speichern.
2. **PC2:** Dasselbe als Auftrag an den Primary. Erwartet: gleiche Steinliste, Diamond Weight aus den Zeilen.
3. **Telefon:** Diese Reparatur öffnen.
   - Keine Steinfelder sichtbar.
   - Karat und Problem ändern. Die Steinliste am Desktop ist unverändert.
4. **Kategorie-Wechsel Gold → Watch:**
   - Am Desktop setzt der Wechsel die Merkmale zurück.
   - Gespeichert sind danach nur die Watch-Merkmale.
   - Steine auf Watch werden abgewiesen (`STONES_INVALID`).
5. **Ungültige Steinzeile** (Menge negativ, Steine als Text): abgewiesen, nichts geändert.

Gezielte Tests ohne Build, alle grün:

| Test | Ergebnis |
|---|---|
| `repair-mobile-parity` | 23/0 |
| `stones` | 148/0 |
| `r5c/repair-parity` | 336/0 |
| `repair-redesign` | 133/0 |
| `repair-workflow` | 99/0 |
| `preg5/mobile-repair` | 152/0 |
| `preg5/mobile-repair-ui` | 121/0 |
| `hotfix-f3` | 3/0 |

Preview Desktop: Anlegen mit Steinliste über `createRepairOnPrimary`. Die Detailseite zeigt beim erneuten Öffnen „Diamond · Qty 2 · 0.50 ct“ und Diamond Weight 0,5 ct.

## v0.8.145 — COMMIT-Sicherheitsfix übernehmen (vorgemerkt 22.12.2026)

- Der Fix aus v0.8.144 (`posting.ts`, Regel in `docs/ai/commit-rollback.md`) **muss** in den Etappe-S-Stand übernommen werden. Er fehlt dort (`2cb9fca5`).
- `posting.ts` ist in `2cb9fca5` identisch mit v0.8.143, die Übernahme sollte also ohne Konflikt gehen.
- Ebenso die beiden Sperr-Korrekturen in `database.ts` (`isReady`) und `write-guard.ts` (vorbereitete Schreibbefehle). Etappe S hat `database.ts` geändert: dort von Hand prüfen, dass die Bedingung erhalten bleibt.
- Nach dem Nachtlauf übernehmen, nicht vorher. Danach laufen `test/p1a/commit-rollback.test.ts` und `test/agent-share/combined-save-failure.test.ts` auf dem gemeinsamen Stand, mit sql.js 1.14.2.
- Offen für v0.8.145: Sperre auch bei gescheitertem ROLLBACK außerhalb von `posting.ts`.
