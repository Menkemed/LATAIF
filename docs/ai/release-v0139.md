# Release-Vorbereitung v0.8.139 (17.–18.12.2026) — noch nicht freigegeben

**Aktueller Kandidat (18.12.): `9eb26076` + Doku-Commit** — 8 Ausgangs-Commits + Partner-Integration (6) + E2E (c410f98d) +
Saldo-Texte (9eb26076). TARGETED_REGRESSION_GREEN. Kein Versionssprung, kein Build, nichts gepusht; Schritt 3 unten erst auf Freigabe.

Stand: Zweig `fix/kleine-korrekturen-0136` (desktop-b1), Code `d3ff3426` + Testpins/Doku (dieser Commit).
Basis: v0.8.138 (`main` 57624488, Tag → 8a14c8be). Kein Versionssprung, kein signierter Build, nichts gepusht.

## Inhalt (8 Commits seit 57624488, alle vom Owner akzeptiert)

| Commit | Änderung | Art |
|---|---|---|
| 5b80ae85 | Consignment + Approval: Produkt-Hover über dem Namen | Anzeige |
| 4c9045a9 | Retouren in Reports/Dashboard einheitlich nach SSOT (wirksam, totalAmount, Rechnungsmonat) | Anzeige/Kennzahl |
| c1215a99 | Retouren-Feinschliff (durchgestrichen, Rest, Liste = Kennzahl, Zähler, Badges) | Anzeige |
| 2f57c941 | Invoice Detail: Invoice Date neben der Nummer, Issued → Invoice Date, Due entfernt | Anzeige |
| a1e5b8b4 | New Repair Desktop/Mobile vereinheitlicht (Watch vorgewählt, keine Item Description, Mobile-Felder aus REPAIR_FIELDS) | Mobile-Seite (Rust-eingebettet) |
| 04e56cea | Nachweise Übertragungsweg (Mobile-Sperre später aufgehoben) | Test |
| 87e11021 | Repair mit Steinliste (INVALID_ITEM_ATTRIBUTES behoben; nur `stones`, nur Gold-Diamond, `normalizeStoneAttributes`) | Regel + Bridge |
| d3ff3426 | Purchases-Liste nach Einkaufsdatum, neueste zuerst; gleicher Tag Nummer/Kennung | Anzeige |

Nicht berührt: VAT, NBR-Export, Hauptbuch, Zahlungen/PAID, Retouren-Buchung, Einkaufslogik. `sales-metrics.ts` nur ergänzt
(keine Zeile entfernt); die geänderten Dashboard-/Report-Leser sind die akzeptierte SSOT-Umstellung aus 4c9045a9.

## Schema und Produktionsdaten

- Kein neues Schema, keine Startmigration. `mobile_field_schema.json` bekommt `repairFields` (eingebettet, kein `deny_unknown_fields`).
- Kompatibilität auf Kopie der Sicherung `2026-12-17_nach-v0.8.138` (`lataif.db`, SHA-256 = Original `65ab04e3…`), nur gelesen
  (Werkzeug Scratchpad `v0139/compat.mts`, Log `compat.log`):
  - 162 Reparaturen: alle flach, 0 mit Steinen, **0 beim Bearbeiten abgewiesen** (neue Merkmalsregel), keine Altschlüssel; 66 mit
    Item Description (bleibt gespeichert, im Bearbeiten weiter sichtbar).
  - 72 Einkäufe: alle mit Einkaufsdatum; 41 stehen in der Liste künftig an anderer Stelle (gewollte Korrektur). Neueste: PUR-71 (13.12.).
  - 0 Verkaufsretouren → Reports/Dashboard zeigen heute dieselben Zahlen; Summe der Monate = Gross (91 776).

## Tests — `TARGETED_REGRESSION_GREEN` (Stand d3ff3426 + Testpins)

- Node: jede Suite, die ein geändertes Modul liest/importiert: **125 Suiten + `preg5/mobile-repair-page` (66/0), ~10 956 Prüfungen, 0 Fehler**.
- Kernsuiten Retouren/PAID/VAT/NBR zusätzlich, alle grün: `b3/sales-metrics-return`, `b4/nbr-export-quantity` 25/25,
  `bridge/return-chain` 70/0, `correct-vat`, `invoice-edit/edit-with-returns` 41/0, `invoice-paid` 21/0, `margin-vat` 30/0,
  `vat-period-lock` 75/0, `return-cancel-status` 151/0, `vat/margin-vat-consistency`, `r5f/returns-consignment-parity`, `reports/sales-metrics-vat-net`.
- TS-Gate `tsconfig.app.json` grün.
- Gemeinsamer E2E-Build (d3ff3426, Feature `e2e`): Client `f7cdd939…`, Primary `940e1dbb…`.
  - Rust: `cargo test --lib mobile_field_schema` 28/0, `cargo test --lib mobile` 130/0.
  - E2E: **`repair-attrs-stones` 24/0 (neu, `REPAIR_ATTRS_STONES_E2E_PROVED`)**, `pre-g5-mobile-repair` `PRE_G5_MOBILE_REPAIR_E2E_PROVED`,
    `mobile-fields` 180/0, `r5c-repair-parity` 132/0.
  - Testpins (veraltet durch akzeptierte Änderung a1e5b8b4, kein Produktfehler):
    - `r5c-repair-parity`: New Repair hat kein Feld „Item Description“ mehr → der Test füllt es nicht mehr, prüft, dass es fehlt,
      und erwartet `item_description = null` (Bearbeiten mit „Glas neu“ unverändert).
    - `pre-g5-mobile-repair` M3: Watch ist vorgewählt und verlangt Brand + Name/Model → Brand/Model gesetzt. Ohne sie wies der
      Primary korrekt ab (`REQUIRED_FIELDS_MISSING`), daher auch der Folgefehler M6 (gestagtes Foto blieb liegen).
- Übernommen ohne neuen Lauf (Code nicht berührt): alle übrigen Suiten des Laufs v0.8.138 (`release-v0138.md`) und des Volllaufs 16.12.

### Nachweise aus `release-pruefung-vormerkungen.md` — am gemeinsamen Build erbracht

| Vormerkung | Nachweis |
|---|---|
| Übertragungsweg `repairFields` | T1: `/mobile` des gebauten Primary trägt `__MOBILE_FIELD_SCHEMA__.repairFields`; New Repair: Watch vorgewählt, Dial/Bezel/Material, Karat nur bei Gold, kein Steinfeld, keine Item Description |
| Mobile → Desktop | T2: Telefon legt Watch-Reparatur mit Dial/Bezel/Material an; Primary zeigt sie im Detail |
| Mobile Edit | T3: Dial am Telefon geändert; Bezel, Material, nicht gezeigtes Merkmal und Item Description (von PC2) bleiben |
| Kategorie-Wechsel am Telefon | T4: Gold → Watch, nur Watch-Merkmale gespeichert |
| `cargo test` mobile_field_schema | 28/0 |
| Steinliste PC2 | S1/S2: PC2 legt an (2 Zeilen, Diamond Weight 0,5 aus den Zeilen) und ändert (1 Zeile, 1,2); PC2 und Primary zeigen sie |
| Steinliste Telefon | S3: kein Steinfeld; Karat + Problem geändert, Steine unverändert |
| Wechsel Gold → Watch | S4: mit Steinen abgewiesen, nichts geändert; ohne Steine nur Watch-Merkmale |
| Ungültige Steinzeilen | S5: Menge negativ, Steine als Text, fremdes Objekt-Merkmal → abgewiesen, Fassung gleich |
| Steinliste am Primary-Desktop | Desktop-Maske über `createRepairOnPrimary` im Preview (17.12.) + `repair-mobile-parity` §S1–S3; im Build über denselben Kern (S1–S5 laufen am Primary) |

## Sicherung und Update (vorbereitet, nichts ausgeführt)

Werkzeuge im Scratchpad `441212328130/scratchpad/v0139/`: `install-0139.ps1` (aus install-0138.ps1, nur Version/Pfade),
`nach-install-0139.cjs` (aus nach-install-0138.cjs; P6-Stichtag unverändert, Reparaturen/Einkäufe/Retouren unverändert).

1. Owner: Primary und PC2 schließen; PC2 bleibt aus (Ausgangskorb vor dessen Update prüfen). PC2-Produktion wird hier nicht verändert.
2. Vollsicherung `2026-12-xx_vor-v0.8.139` auf E: (`E:\LATAIF\Manual-Backups`) und F: (`F:\LATAIF-Backups`), Manifeste gleich, `integrity_check` auf Kopie.
3. Nach Freigabe: Versionssprung 0.8.139 + Release Notes, signierter Release-Build in `release-staging\v0.8.139`, Prüfung (Signatur,
   latest.json ohne BOM, Frontend eingebettet, keine E2E-Werkzeuge), Veröffentlichung.
4. Installation `install-0139.ps1 -Sicherung … -SetupSha …` (erst `-Probe`). App nicht starten — Erststart durch den Owner.
5. Nachprüfung lesend auf Kopie (`nach-install-0139.cjs`), Sicherung `nach-v0.8.139` E:+F:.
6. PC2 danach auf 0.8.139 (Mobile-Felder und Steinliste über PC2 brauchen den aktualisierten Primary; PC2-Befehle abwärtskompatibel).
7. Nach Erststart einmal am echten Telefon: New Repair zeigt Watch-Felder (eingebettete Seite kommt erst mit dem Build).

## Offene Risiken

- Telefon prüft Pflichtfelder (Watch: Brand, Name/Model) nicht vorab; der Primary weist mit klarer Meldung ab, nichts gebucht. Gering.
- Purchases-Liste: 41 von 72 Einkäufen stehen anders als bisher (gewollt; Owner kennt die neue Reihenfolge noch nicht aus der Produktion).
- Dashboard/Reports: Retouren jetzt nach Rechnungsmonat statt Erstattungsdatum (gewollt); Produktion hat 0 Retouren → keine sichtbare Änderung heute.
- Echtes Telefon nicht im Lauf (Edge mit der echten /mobile-Seite des gebauten Primary) → Schritt 7.
- `CLEAN_TEST_BASELINE_READY` nicht gesetzt; gültig ist `TARGETED_REGRESSION_GREEN`.

## Nachtrag 17.12. — Release zurückgestellt: Partner-Integration (lokal, nicht abgenommen)

Owner: Prüfung 764b4953 akzeptiert, **nicht freigeben**; zuerst Integration des bestehenden Partner-Systems. Keine neue
Buchhaltungslogik: Anzeige aus `partnerItemsOverview`, Handlungen = derselbe `PartnerItemsPanel` (eingebettet), Zahlung beim
Anlegen = dieselbe `recordItemMovementInHouse` in der Einkaufs-Transaktion. VAT/NBR/Rechte/Lieferantenabrechnung unverändert.

| Commit | Aufgabe |
|---|---|
| 1a961115 | 1 Collection: lila „Partner · 50%“ (Karte + Modellkarte), Filter All/Own/Partner items + Partnername |
| dcbfe14e | 2 Item Details „Partner Information“ (Kostenanteile LATAIF/Partner, Zahlungen/Balken, Saldo, Verkauf, Settle, Links) |
| 4e9ec448 | 3 New Purchase: Partnerzahlung je Partner/Zeile (Not paid yet / Paid to LATAIF / Paid directly to supplier) |
| b9001d31 | 4 Purchase Details: Partnerartikel + Zahlungen erfassen/bearbeiten/stornieren |
| 4bcd250f | 5 Verkaufs-Artikelauswahl: Badge „Partner · x%“ |

Tests: `partner-tags` 13/0, `partner-purchase-create-payment` 20/0 (Not paid, LATAIF, Überzahlung → Guthaben, direkt an Lieferant,
gemischter Einkauf mit zwei Partnern, 6 Abweisungen ohne halbe Buchung, PC2 einmal + Wiederholung, SALES ohne Zahlungsrecht);
gezielte Node-Regression aller Konsumenten 172/172 Suiten rc=0; TS-Gate grün. Preview (Vite 5175): Kennzeichnung/Filter,
Item Details, Purchase Details (Einlage + Storno), New Purchase mit Zahlung 600 → Guthaben 100 geprüft.
**Offen vor Release:** Owner-Abnahme der Preview; E2E am gemeinsamen Build (Primary + PC2) für New Purchase mit Partnerzahlung
und Item/Purchase Details; danach Release-Prüfung v0.8.139 auf neuem Kopf aktualisieren.

### E2E-Regression Partner-Integration (17.12., Owner-Abnahme der Preview erteilt)
Gemeinsamer E2E-Build auf 3ff570c7: Client 3e6e483975c09f37, Primary 513dbf3d399342a3 (kein Rust-Code geändert).
| Suite | Ergebnis |
|---|---|
| `partner-integration` (neu) | 26/0 PROVED — PC2 Collection Kennzeichnung/Filter; Item Details (Kostenanteile, Links, Saldo); Zahlung aus Item Details erfassen 200, bearbeiten → 250 (alte storniert), Storno aus Purchase Details; gleicher Saldo PC2 Purchase Details = Primary Partnerseite; gemischter Einkauf über PC2 (eigene Zeile + Bashir 50 % Überzahlung 600 → Guthaben +100 + Zeile mit zwei Partnern, Chalid direkt an Lieferant 400, Bashir bank 600) genau einmal, Wiederholung derselben Kennung ohne zweite Wirkung; Abweisungen (über Zeilenwert, Direktzahlung > Lieferantenrest) ohne Einkauf/Bewegung; Storno der Direktzahlung → Lieferant wieder voll offen; Sales-Auswahl Badge; Hauptbuch ausgeglichen, PARTNER_ITEM_BALANCE = Bewegungen; PC2 ohne DB |
| `partner-items-pc2` | 29/0 |
| `partner-settle-confirm` | 37/0 |
| `mobile-purchase` | PASS (purchases.create vom Telefon unverändert) |

Berechtigung (SALES ohne Zahlungsrecht → PERMISSION_DENIED beim Einkauf mit Partnerzahlung) über denselben Befehlsweg in
`partner-purchase-create-payment` (Node) und `partner-permissions` nachgewiesen. **Übernommen ohne Wiederholung:** alle übrigen
v0.8.139-Nachweise (Repair/Mobile/Steinliste/Schema, Rust 28/0 + 130/0, Retouren/PAID/VAT/NBR, Einkaufsliste, Kompatibilität) —
seit 764b4953 keine Datei dieser Bereiche geändert (Diff: nur Partner-UI, Collection/Item/Purchase/Invoice-Seiten, purchases.create
Partnerzahlung, Zahlungsrecht-Erkennung). Status: **TARGETED_REGRESSION_GREEN auf 3ff570c7 (+ E2E-Datei)**, nicht gebumpt/gepusht.
Bestätigt: (1) E2E Primary/PC2 jetzt erbracht; (2) Release-Prüfung auf neuem Kopf hiermit nachgezogen; (3) Einkaufs-Artikelauswahl
bewusst ohne Partner-Badge (nur Sales verlangt).

## Nachtrag 18.12. — Partner-Saldo-Texte (Owner-Auftrag, Release kurz angehalten)

Commit **9eb26076**: eine Quelle `src/core/partners/partner-balance-text.ts`. Nur Anzeige, Farben unverändert, keine Logik/Buchung.
- „LATAIF owes partner" → **We need to pay [Partnername]**; „Partner owes LATAIF" → **[Partnername] needs to pay us**; ausgeglichen
  („Balanced"/„settled"/„nothing open") → **No outstanding balance**; Summen über Partner → **We need to pay partners** / **Partners need to pay us**.
- Stellen: Partnerseite (Kontobox, Kacheln, Filterchips, Legende, Artikelzeilen, Karte), Item Details + Purchase Details (eingebettetes
  Panel, Zahlungs-/Direkt-/Verrechnungsdialog), Kundenkonto (Partnerblock, Verrechnungsliste), Settle-Balance-Dialog, Ownership-Dialog,
  Business Reports (Payables/Receivables-Kacheln + Excel-Zeilen). Statuspille „Settled — no outstanding balance".
- Unverändert (bewusst): Kunden-/Agent-Salden („client owes", „Agent owes us") — keine Partnertexte; Fehlermeldungen des Kerns
  (Abweisungstexte in item-participation-house/offsets) — Logikschicht, nicht angefasst.

Prüfung: TS-Gate grün; Node 33/33 (alle `test/partner-items` inkl. neu `partner-balance-text` 4/0, Kundenkonto, Reports, VAT, r3-Matrix);
Preview (Partnerseite, Item Details pv-o1/pv-o2, Business Reports) nur neue Texte, keine alten; E2E-Build 9eb26076 (Client 4d607aeb…,
Primary 0e9b853f…): partner-settle-confirm 37/0, b23-purchase-offset 160/0, partner-integration 26/0. Alle übrigen Nachweise unberührt.

### Release Notes v0.8.139 (Entwurf)
- Partnerartikel überall erkennbar: lila „Partner · 50 %" in Collection/Inventory, Filter Own/Partner + Partnername, Kennzeichnung in der Rechnungs-Artikelauswahl.
- Item Details und Purchase Details: Partner Information mit Kostenanteilen, Zahlungen (an LATAIF / direkt an Lieferant), Saldo; erfassen, bearbeiten, stornieren direkt dort.
- New Purchase: optionale Partnerzahlung je Zeile (Not paid yet / Paid to LATAIF / Paid directly to supplier) — genau einmal gebucht.
- Partnersalden in klaren Worten: „We need to pay …", „… needs to pay us", „No outstanding balance".
- Retouren in Reports/Dashboard einheitlich; Invoice Date neben der Nummer; Purchases nach Einkaufsdatum; New Repair Desktop/Mobile einheitlich, Steinliste behoben; Produkt-Hover in Consignment/Approval.

## Nachtrag 18.12. — Partner-Fehlermeldungen (Commit 46c0dbf0)
Sichtbare Abweisungstexte im Partnerkern (item-participation-house, partner-offsets, partner-receivable-offsets) im Wortlaut
„we need to pay this partner …" / „this partner needs to pay us …" / „no outstanding balance …". Codes, Rechte, Logik unverändert
(Diff nur Zeichenketten, 13 Zeilen). TS-Gate grün, Node 34/34 (Partner, Kundenkonto, Offsets, Reports, VAT, r3-Matrix).

## Release-Build (Owner-Freigabe 18.12., Staging `E:\software\lataif\release-staging\v0.8.139`)
- Build-Commit `7c28ecff` „v0.8.139: Version + Release Notes" (package.json/-lock, tauri.conf.json, Cargo.toml/.lock, `RELEASE_NOTES_v0.8.139.md`).
- Setup `LATAIF_0.8.139_x64-setup.exe` 18 274 726 Byte, SHA-256 `5255506b648c5bdd6e6afd3d0c658f9221ffe7d320937e629de103d63ecfb85e`;
  `.sig` `28e50d46…`; `latest.json` `c7421115…` (ohne BOM, Signatur = .sig, URL → v0.8.139).
- Updater-Signatur gültig (6C3EE2144C0C6F91), Gegenprobe abgelehnt; Setup- und Programmversion 0.8.139; `lataif.exe` `832c4196…`;
  keine E2E-Werkzeuge; Frontend 311/311 eingebettet. Programm nicht gestartet.

## Veröffentlichung, Installation, Abschluss (18.12.) — KANONISCH ABGESCHLOSSEN
- Veröffentlicht: origin/main Fast-Forward 57624488 → 7d73488b; annotierter Tag `v0.8.139` → `7c28ecff`; GitHub Release öffentlich,
  Latest, 3 Assets; `releases/latest` → v0.8.139, latest.json/.sig byte-gleich Staging. Installer in `E:\LATAIF\Installer\v0.8.139` (SHA 5255506b… gleich).
- Sicherung `2026-12-18_vor-v0.8.139` E:+F: ok (2782 Dateien, 2207 Medien, beide DB ok); Probelauf install-0139 -Probe grün.
- Installation Primary (`/S /UPDATE`, UAC durch Owner): ExitCode 0, 0.8.138 → 0.8.139, Registrierung „LATAIF 0.8.139" `E:\LATAIF\App`,
  `lataif.exe` 508ced60…; Daten nach Installation byte-gleich Sicherung (lataif.db b386415e…, Server 83fd5494…).
- Erster Start durch Owner ok. Nachprüfung `nach-install-0139.cjs` (nur lesend, Kopie): 34/0 — keine fachliche Änderung, Hauptbuch
  ausgeglichen, Partnerbewegungen/-anteile wie Sicherung, Ausgangskorb leer (Cursor 8893 = Server), C1 12 Foto-Aufträge bereinigt.
- Sicherung `2026-12-18_nach-v0.8.139` E:+F: ok (2782 Dateien, 2207 Medien, beide DB ok).
- Offen: PC2 muss auf 0.8.139 (vorher Ausgangskorb prüfen; PC2-Produktion nicht von hier verändert).
