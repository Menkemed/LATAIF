# Vormerkungen für die gemeinsame Release-Prüfung (nächster Build nach v0.8.138)

Stand 17.12.2026, Zweig `fix/kleine-korrekturen-0136`. Diese Punkte brauchen einen echten Build; im Code und in gezielten Tests sind sie bereits nachgewiesen.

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

## Offener Befund (vorbestehend, nicht behoben, Owner-Entscheidung)

- Der Reparatur-Kern (`repair-rules.ts` `attributes()`) nimmt keine Steinliste an. Das betrifft Anlegen und Ändern, am Desktop wie vom Telefon.
- Folge: Desktop New Repair bei Gold-Diamond Jewellery mit eingetragenen Steinzeilen wird beim Speichern mit `INVALID_ITEM_ATTRIBUTES` abgewiesen.
- Eine Zeile mit Steinliste, etwa aus Altdaten, lässt sich nicht ändern. Die Daten bleiben dabei unverändert.
- Die Steinliste auf Mobile ist vom Owner zurückgestellt.
