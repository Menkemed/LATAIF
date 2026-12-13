// ════════════════════════════════════════════════════════════════════════════
// MULTI-BRANCH READ-ONLY — Schema-Kompatibilität eines Filialabzugs (Final Acceptance, Owner 13.12.2026).
// Abweichende App-Versionen mit kompatiblem Schema werden angenommen; tatsächlich inkompatible Schemata zuverlässig
// abgelehnt — auch wenn sich die SQLite-Datei öffnen lässt (der Ladeweg legt mit SCHEMA fehlende Tabellen leer an).
// Referenz und Ladeweg wie in `initDatabaseFromSnapshot`: schema.sql + die Migrationen aus database.ts.
// Nur künstliche Testdaten (In-Memory-sql.js). Run: node test/filialansicht/schema-kompat.test.ts
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });
const { schemaVon, pruefeSchema, versionNeuer, kompatFehler, E_SCHEMA_INKOMPATIBEL } = await import('../../src/core/filialansicht/schema-kompat.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) { PASS++; console.log('  ✓ ' + m); } else { fails.push(m); console.log('  x ' + m); } };

const SCHEMA = src('src/core/db/schema.sql');
const dbSrc = src('src/core/db/database.ts');
const start = dbSrc.indexOf('const migrations: string[] = [');
const MIGRATIONS = [...dbSrc.slice(start, dbSrc.indexOf('\n  ];', start)).matchAll(/`([^`]*)`/g)].map((m) => m[1]);
type Db = InstanceType<typeof SQL.Database>;
const migrieren = (d: Db): void => { d.run(SCHEMA); for (const s of MIGRATIONS) { try { d.run(s); } catch { /* schon da */ } } };
const frisch = (): Db => { const d = new SQL.Database(); migrieren(d); return d; };
const REFERENZ = schemaVon(frisch());

/** Wie der Ladeweg: Original-Schema, dann SCHEMA + Migrationen auf derselben Datei, dann prüfen. */
function laden(bytes: Uint8Array, abzugNeuer: boolean) {
  const d = new SQL.Database(bytes);
  const original = schemaVon(d);
  migrieren(d);
  const k = pruefeSchema(original, schemaVon(d), REFERENZ, abzugNeuer);
  const kunden = (() => { try { return Number(d.exec('SELECT COUNT(*) FROM customers')[0].values[0][0]); } catch { return -1; } })();
  d.close();
  return { k, kunden };
}
const mitKunde = (d: Db): Uint8Array => {
  d.run(`INSERT INTO customers (id, branch_id, first_name, last_name, country, language, vip_level, preferences, customer_type, sales_stage, created_at, updated_at)
    VALUES ('c1','b1','Yateem','Kunde','BH','en',0,'[]','collector','active','2026-12-01','2026-12-01')`);
  return d.export();
};
const spalten = (t: string): number => REFERENZ.get(t)?.size ?? 0;
ok(REFERENZ.size > 50 && spalten('invoices') > 20, `Referenz = was diese App anlegt (${REFERENZ.size} Tabellen, invoices ${spalten('invoices')} Spalten)`);

console.log('A kompatibel — gleiche, ältere und neuere App-Version');
let r = laden(mitKunde(frisch()), false);
ok(r.k.ok && r.kunden === 1, 'gleiche Version: angenommen, Daten lesbar');
{ // ältere App: nur das Grundschema, keine der späteren Migrationen
  const d = new SQL.Database(); d.run(SCHEMA);
  const fehltVorher = [...REFERENZ.keys()].filter((t) => !schemaVon(d).has(t)).length;
  r = laden(mitKunde(d), false);
  ok(fehltVorher > 0 && r.k.ok && r.kunden === 1, `ältere Version (Grundschema, ${fehltVorher} Tabellen fehlen noch): nach den Migrationen im Speicher angenommen`);
}
{ // ältere App: eine später hinzugekommene Spalte fehlt noch → Migration zieht sie nach
  const d = frisch(); d.run('ALTER TABLE invoices DROP COLUMN final_issued_at');
  r = laden(mitKunde(d), false);
  ok(r.k.ok, 'ältere Version ohne nachträgliche Spalte (final_issued_at): Migration ergänzt, angenommen');
}
{ // neuere App: zusätzliche Tabelle und Spalte
  const d = frisch(); d.run('CREATE TABLE zukunft_tabelle (id TEXT PRIMARY KEY, x TEXT)'); d.run('ALTER TABLE invoices ADD COLUMN zukunft_spalte TEXT');
  r = laden(mitKunde(d), true);
  ok(r.k.ok && r.kunden === 1, 'neuere Version mit zusätzlicher Tabelle/Spalte: angenommen (Version 9.9.9 erzwingt kein Update)');
}

console.log('B inkompatibel — zuverlässig abgelehnt, obwohl sich die Datei öffnen lässt');
{ // fremde SQLite-Datei
  const d = new SQL.Database(); d.run('CREATE TABLE notizen (id INTEGER, text TEXT)'); d.run("INSERT INTO notizen VALUES (1,'x')");
  r = laden(d.export(), false);
  ok(!r.k.ok && r.k.grund === 'KEINE_LATAIF_DATENBANK', `fremde SQLite-Datei: abgelehnt (${!r.k.ok ? r.k.fehlt.slice(0, 3).join(', ') : ''}) — obwohl SCHEMA danach alle Tabellen leer angelegt hätte`);
}
{ // leere SQLite-Datei
  r = laden(new SQL.Database().export(), false);
  ok(!r.k.ok && r.k.grund === 'KEINE_LATAIF_DATENBANK', 'leere SQLite-Datei: abgelehnt');
}
{ // LATAIF-ähnlich, aber eine Kerntabelle fehlt
  const d = frisch(); d.run('DROP TABLE invoice_lines');
  r = laden(d.export(), false);
  ok(!r.k.ok && r.k.grund === 'KEINE_LATAIF_DATENBANK' && r.k.fehlt.includes('invoice_lines'), 'Kerntabelle fehlt im Original: abgelehnt (würde sonst leer angelegt)');
}
{ // neuere App hat eine Grundspalte umbenannt → hier würde sie leer gelesen
  const d = frisch(); d.run('ALTER TABLE invoices RENAME COLUMN gross_amount TO gross_total');
  r = laden(mitKunde(d), true);
  ok(!r.k.ok && r.k.grund === 'NEUERE_VERSION_ENTFERNT' && r.k.fehlt.includes('invoices.gross_amount'), 'neuere Version mit umbenannter Spalte: abgelehnt');
}
{ // neuere App hat eine später hinzugekommene Spalte entfernt — die Migration würde sie hier nur LEER nachziehen
  const d = frisch(); d.run('ALTER TABLE invoices DROP COLUMN final_issued_at');
  r = laden(mitKunde(d), true);
  ok(!r.k.ok && r.k.grund === 'NEUERE_VERSION_ENTFERNT', 'neuere Version ohne bekannte Spalte: abgelehnt (kein leeres Nachziehen bei neueren Abzügen)');
}
{ // gleiche/ältere Version, Grundspalte umbenannt — keine Migration kann das reparieren
  const d = frisch(); d.run('ALTER TABLE products RENAME COLUMN purchase_price TO einkauf');
  r = laden(mitKunde(d), false);
  ok(!r.k.ok && r.k.grund === 'NICHT_MIGRIERBAR' && r.k.fehlt.includes('products.purchase_price'), 'nicht migrierbare Abweichung: abgelehnt');
}
{ // Fehlertext
  const e = kompatFehler({ ok: false, grund: 'NICHT_MIGRIERBAR', fehlt: ['products.purchase_price'] });
  ok(e.message.startsWith(E_SCHEMA_INKOMPATIBEL) && e.message.includes('products.purchase_price'), 'Fehler nennt Code und fehlende Spalte');
}

console.log('C Richtung und Einbau');
ok(versionNeuer('9.9.9', '0.8.134') && !versionNeuer('0.8.100', '0.8.134') && !versionNeuer('0.8.134', '0.8.134'), 'Versionsvergleich nur für die Richtung');
const fn = dbSrc.slice(dbSrc.indexOf('export async function initDatabaseFromSnapshot'), dbSrc.indexOf('installWriteGuard(d, nurLesenSperre)'));
ok(fn.indexOf('const original = schemaVon(d)') > 0 && fn.indexOf('const original = schemaVon(d)') < fn.indexOf('schemaUndMigrationen(d)'),
  'Ladeweg: Original-Schema VOR SCHEMA/Migrationen erfasst');
ok(/schemaUndMigrationen\(ref\)/.test(fn) && /pruefeSchema\(original, schemaVon\(d\), referenz, !!opts\.abzugNeuer\)/.test(fn) && /if \(!k\.ok\) \{ d\.close\(\); throw kompatFehler\(k\); \}/.test(fn),
  'Ladeweg: Referenz aus derselben Folge, Prüfung vor jeder Nutzung, Abbruch bei Inkompatibilität');
const tor = src('src/components/filialansicht/FilialansichtTor.tsx');
ok(/const abzugNeuer = versionNeuer\(g\.appVersion, i\.appVersion\)/.test(tor) && /initDatabaseFromSnapshot\(new Uint8Array\(buf\), \{ abzugNeuer \}\)/.test(tor) && /FILIALANSICHT_SCHEMA_INKOMPATIBEL/.test(tor),
  'Tor: Richtung aus den Versionen, verständliche Meldung');

console.log(`\nfilialansicht schema-kompat: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const x of fails) console.log('  FAIL ' + x); process.exit(1); }
console.log('MULTI_BRANCH_SCHEMA_COMPAT_PROVED');
