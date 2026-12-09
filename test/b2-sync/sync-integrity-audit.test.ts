// B2 — Sync-Datenintegrität: AUDIT-Nachweise (kein Fix). Reproduziert auf einer isolierten sql.js-Datenbank mit dem
// ECHTEN Anwendepfad (`applySyncChange` → Vertrag → `applyUpsert`), dem ECHTEN Revisions-Trigger aus `database.ts` und
// der ECHTEN Schnappschussregel von `trackChange` (die ganze Zeile frisch per SELECT *). Der Server-Log wird als
// geordnete Liste nachgebildet — genau das liefert `/api/sync/pull` (`ORDER BY id`, ohne Herkunft).
//
// Die Prüfungen mit „BEFUND" belegen einen bestätigten Fehler: sie sind GRÜN, solange der Fehler besteht. Ein späterer
// Fix kehrt sie bewusst um (dann sind sie als Regressionsschutz neu zu formulieren).
// Run: node test/b2-sync/sync-integrity-audit.test.ts
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import initSqlJs from 'sql.js';
import { applySyncChange } from '../../src/core/sync/apply-change.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const SQL = await initSqlJs({ locateFile: () => join(repo, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm') });
const src = (p: string): string => readFileSync(join(repo, p), 'utf8').replace(/\r\n/g, '\n');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
type Db = { run(s: string, p?: unknown[]): unknown; exec(s: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }> };
type Change = { id: number; table_name: string; record_id: string; action: string; data: string };

// Der echte Trigger der Kundenfassung, wörtlich aus database.ts.
const DBTS = src('src/core/db/database.ts');
const TRIGGER = /`(CREATE TRIGGER trg_customers_revision[\s\S]*?END)`/.exec(DBTS)?.[1] ?? '';
ok(TRIGGER.includes('WHEN NEW.revision = OLD.revision'), 'SETUP der echte Fassungs-Trigger der Kunden ist geladen');

function neueDb(): Db {
  const db = new SQL.Database() as unknown as Db;
  db.run(`CREATE TABLE customers (id TEXT PRIMARY KEY, branch_id TEXT, first_name TEXT, phone TEXT, notes TEXT,
    revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT)`);
  db.run(TRIGGER);
  db.run(`CREATE TABLE products (id TEXT PRIMARY KEY, branch_id TEXT, name TEXT, planned_sale_price REAL, image_description TEXT, updated_at TEXT)`);
  return db;
}
const zeile = (db: Db, t: string, id: string): Record<string, unknown> => {
  const r = db.exec(`SELECT * FROM ${t} WHERE id = ?`, [id])[0];
  return r ? Object.fromEntries(r.columns.map((c, i) => [c, r.values[0][i]])) : {};
};
/** Die Schnappschussregel von trackChange: die GANZE Zeile, frisch gelesen, NACH dem lokalen Schreiben. */
let seq = 0;
const schnappschuss = (db: Db, t: string, id: string): Change => ({ id: ++seq, table_name: t, record_id: id, action: 'update', data: JSON.stringify(zeile(db, t, id)) });
/** Ein lokaler Schreibvorgang wie im Store: UPDATE (Trigger zählt die Fassung), danach der Changelog-Schnappschuss. */
function lokal(db: Db, t: string, id: string, set: Record<string, unknown>, outbox: Change[]): void {
  const k = Object.keys(set);
  db.run(`UPDATE ${t} SET ${k.map((x) => `${x} = ?`).join(', ')} WHERE id = ?`, [...k.map((x) => set[x]), id]);
  outbox.push(schnappschuss(db, t, id));
}
const anwenden = (db: Db, cs: Change[]): void => { for (const c of cs) applySyncChange(db, c); };

// ── Code-Belege: die Eigenschaften, auf denen die Befunde beruhen ──────────────────────────────────────────────
const SVC = src('src/core/sync/sync-service.ts');
const APPLY = src('src/core/sync/apply-change.ts');
const ROUTES = src('src-tauri/src/sync/routes.rs');
const SHARED = src('src/core/data/shared-write.ts');
ok(/const result = db\.exec\(`SELECT COUNT\(\*\) FROM \$\{table\} WHERE id = \?`, \[id\]\);[\s\S]*?db\.run\(`UPDATE \$\{table\} SET \$\{setClause\} WHERE id = \?`/.test(APPLY)
  && !/revision\s*[<>]/.test(APPLY.slice(APPLY.indexOf('export function applyUpsert'), APPLY.indexOf('export function changeContractViolation'))),
  'CODE applyUpsert: existiert die Zeile, wird überschrieben — ohne Fassungs-, Zeit- oder Herkunftsvergleich');
ok(/FROM sync_changelog\s+WHERE tenant_id = \?1 AND id > \?2\s+ORDER BY id ASC LIMIT 1000/.test(ROUTES)
  && /INSERT INTO sync_changelog \(tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at\)/.test(ROUTES),
  'CODE Server: Pull liefert ALLE Einträge ab dem Stand (auch die eigenen); der Legacy-Push speichert keine Herkunft/Fassung/Kennung');
ok(/ADD COLUMN record_revision INTEGER;\s*ALTER TABLE sync_changelog ADD COLUMN operation_id TEXT;/.test(src('src-tauri/src/sync/migrations.rs')),
  'CODE Server-Log hat die Spalten record_revision/operation_id schon (heute vom Legacy-Push nicht befüllt)');
ok(/const rows = query\(`SELECT \* FROM \$\{tableName\} WHERE id = \?`, \[recordId\]\);\s*if \(rows\.length > 0\) syncData = rows\[0\];/.test(SVC),
  'CODE trackChange schreibt die GANZE aktuelle Zeile in den Changelog (Schnappschuss, nicht die Änderung)');
ok(/WHERE synced = 0 ORDER BY id ASC LIMIT 100`/.test(SVC) && /const pushed = await pushChanges\(\);\s*const pulled = await pullChanges\(\);/.test(SVC),
  'CODE ein Sync-Lauf schiebt höchstens 100 eigene Einträge und holt danach ALLES bis zum Kopf (auch Echos)');
ok(/const prepared = await prepareRecordImages\(/.test(SVC) && /const r = await fetch\(`\$\{url\}\/api\/sync\/pull\?since=/.test(SVC)
  && /runExclusive\(async \(\) => \{\s*const pushed = await pushChanges/.test(SVC)
  && /return \{ kind: 'ok', value: await adapters\.local\(\), replayed: false \};/.test(SHARED),
  'CODE der Lauf wartet zwischen Push und Anwenden (fetch, Bildvorbereitung); lokale Masken-Schreibvorgänge (`adapters.local`) laufen NICHT im exklusiven Platz');
ok(/Sie erlaubt außerdem einen Schreibweg, der die Fassung ausdrücklich\s*--\s*selbst setzt — heute gibt es keinen\./.test(DBTS),
  'CODE der Trigger-Kommentar nimmt an, kein Weg setze die Fassung selbst — der Sync-Anwendepfad tut es');

// ── S1 eigenes altes Echo trifft auf neueren lokalen Stand ───────────────────────────────────────────────────
{
  const db = neueDb(); const out: Change[] = [];
  db.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES ('c1','b','Ali','111',1,'T0')`);
  lokal(db, 'customers', 'c1', { phone: '222', updated_at: 'T1' }, out);   // c#1 → geschoben (Server s1)
  const server = [out[0]];
  lokal(db, 'customers', 'c1', { phone: '333', updated_at: 'T2' }, out);   // c#2 → noch NICHT geschoben (Rückstand >100 / Wettlauf)
  ok(zeile(db, 'customers', 'c1').revision === 3, 'S1 vorher: lokal phone 333, Fassung 3');
  anwenden(db, server);                                                    // Pull: das eigene Echo s1
  const z = zeile(db, 'customers', 'c1');
  ok(z.phone === '222' && z.revision === 2 && z.updated_at === 'T1',
    `S1 BEFUND eigenes älteres Echo überschreibt den neueren lokalen Stand — und setzt die Fassung ZURÜCK (${JSON.stringify([z.phone, z.revision])})`);
  // S1b dauerhaft: ein späterer, ordentlich getrackter Schreibvorgang (z. B. KI-Beschreibung, Notiz) schnappt die
  // zurückgesetzte Zeile — sein Eintrag kommt im Log NACH dem richtigen c#2.
  lokal(db, 'customers', 'c1', { notes: 'Notiz' }, out);                  // c#3, Schnappschuss mit phone 222
  server.push(out[1], out[2]);                                             // nächster Lauf: c#2, c#3
  anwenden(db, [out[1], out[2]]);
  const end = zeile(db, 'customers', 'c1');
  ok(end.phone === '222' && end.notes === 'Notiz',
    `S1b BEFUND nach dem nächsten Lauf bleibt der ALTE Wert dauerhaft (phone ${String(end.phone)} statt 333) — die Eingabe 333 ist verloren`);
}
// ── S2 fremder neuerer Eintrag trifft auf älteren lokalen Stand (gewollt) ─────────────────────────────────────
{
  const db = neueDb();
  db.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES ('c1','b','Ali','111',1,'T0')`);
  anwenden(db, [{ id: 1, table_name: 'customers', record_id: 'c1', action: 'update', data: JSON.stringify({ id: 'c1', branch_id: 'b', first_name: 'Ali', phone: '999', revision: 2, updated_at: 'T5' }) }]);
  ok(zeile(db, 'customers', 'c1').phone === '999' && zeile(db, 'customers', 'c1').revision === 2, 'S2 ein fremder neuerer Stand kommt an (so soll es bleiben)');
}
// ── S2b fremder VERALTETER Eintrag (Alt-PC2 mit eigener DB, Basis Fassung 1) trifft auf neueren Primary-Stand ─────
{
  const db = neueDb(); const out: Change[] = [];
  db.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES ('c1','b','Ali','111',1,'T0')`);
  lokal(db, 'customers', 'c1', { phone: '222', updated_at: 'T1' }, out);
  lokal(db, 'customers', 'c1', { first_name: 'Ali Hassan', updated_at: 'T2' }, out);   // Primary bei Fassung 3
  anwenden(db, [{ id: 7, table_name: 'customers', record_id: 'c1', action: 'update',
    data: JSON.stringify({ id: 'c1', branch_id: 'b', first_name: 'Ali', phone: '111', notes: 'PC2', revision: 2, updated_at: 'T1b' }) }]);
  const z = zeile(db, 'customers', 'c1');
  ok(z.first_name === 'Ali' && z.phone === '111' && z.revision === 2,
    `S2b BEFUND ein veralteter fremder Vollschnappschuss überschreibt ALLE neueren Felder (Name, Telefon) und senkt die Fassung (${JSON.stringify([z.first_name, z.phone, z.revision])})`);
}
// ── S3 derselbe Eintrag mehrfach ──────────────────────────────────────────────────────────────────────────────
{
  const db = neueDb(); const out: Change[] = [];
  db.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES ('c1','b','Ali','111',1,'T0')`);
  lokal(db, 'customers', 'c1', { phone: '222' }, out);
  anwenden(db, [out[0], out[0], out[0]]);
  ok(zeile(db, 'customers', 'c1').revision === 2, 'S3 dreimal derselbe Eintrag auf demselben Stand: keine Wirkung, keine Fassungserhöhung (R6D-Echoschutz greift)');
  lokal(db, 'customers', 'c1', { phone: '333' }, out);
  anwenden(db, [out[0]]);
  ok(zeile(db, 'customers', 'c1').phone === '222', 'S3 BEFUND kommt derselbe Eintrag NACH einer neueren lokalen Änderung noch einmal, setzt er sie zurück');
}
// ── S4 verzögert / außer der Reihe ────────────────────────────────────────────────────────────────────────────
{
  const db = neueDb();
  db.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES ('c1','b','Ali','111',1,'T0')`);
  const v = (rev: number, phone: string, i: number): Change => ({ id: i, table_name: 'customers', record_id: 'c1', action: 'update',
    data: JSON.stringify({ id: 'c1', branch_id: 'b', first_name: 'Ali', phone, revision: rev, updated_at: 'T' + rev }) });
  anwenden(db, [v(3, '333', 2), v(2, '222', 3)]);   // Log-Reihenfolge ≠ Entstehungsreihenfolge (z. B. zwei Alt-Geräte)
  ok(zeile(db, 'customers', 'c1').phone === '222' && zeile(db, 'customers', 'c1').revision === 2,
    'S4 BEFUND kommt ein älterer Stand im Log nach einem neueren, gewinnt der ältere (letzter Eintrag gewinnt, nicht die neuere Fassung)');
}
// ── S5 Artikel: KEINE Fassung — nichts, womit sich alt und neu unterscheiden ließe ─────────────────────────────
{
  const schema = JSON.parse(src('src/core/sync/sync-business-schema.json')) as { tables: Record<string, { allowed_fields: string[]; allowed_operations: string[] }> };
  const ohne = Object.entries(schema.tables).filter(([, c]) => !c.allowed_fields.includes('revision') && c.allowed_operations.includes('update')).map(([t]) => t);
  ok(ohne.includes('products') && ohne.includes('payments') && ohne.includes('purchase_lines') && ohne.includes('invoice_lines'),
    `S5 BEFUND ${ohne.length} aktualisierbare Sync-Tabellen ohne Fassung, darunter products, payments, invoice_lines, purchase_lines`);
  const db = neueDb(); const out: Change[] = [];
  db.run(`INSERT INTO products (id, branch_id, name, planned_sale_price, updated_at) VALUES ('p1','b','Datejust',5000,'T0')`);
  lokal(db, 'products', 'p1', { planned_sale_price: 5200, updated_at: 'T1' }, out);
  lokal(db, 'products', 'p1', { planned_sale_price: 5400, updated_at: 'T2' }, out);
  anwenden(db, [out[0]]);
  ok(zeile(db, 'products', 'p1').planned_sale_price === 5200, 'S5 BEFUND Artikelpreis: eigenes älteres Echo setzt 5400 auf 5200 zurück');
}
// ── S6 Wiederherstellung einer älteren Sicherung: hier SIND die eigenen Echos die Rettung ────────────────────────
{
  const db = neueDb(); const out: Change[] = [];
  db.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES ('c1','b','Ali','111',1,'T0')`);
  lokal(db, 'customers', 'c1', { phone: '222', updated_at: 'T1' }, out);
  const sicherung = zeile(db, 'customers', 'c1');                     // Sicherung bei Fassung 2 (Stand bis s1)
  lokal(db, 'customers', 'c1', { phone: '333', updated_at: 'T2' }, out);   // danach gearbeitet, geschoben (s2)
  // Wiederherstellen: Zeile UND Stand (sync_cursor liegt in derselben Datenbank) auf den Sicherungszeitpunkt.
  const wieder = neueDb();
  wieder.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES (?,?,?,?,?,?)`,
    ['c1', 'b', 'Ali', sicherung.phone, sicherung.revision, sicherung.updated_at]);
  anwenden(wieder, [out[1]]);                                          // der Pull ab dem alten Stand liefert s2 (eigen!)
  ok(zeile(wieder, 'customers', 'c1').phone === '333' && zeile(wieder, 'customers', 'c1').revision === 3,
    'S6 nach dem Wiederherstellen bringt das EIGENE Echo s2 den späteren Stand zurück (Recovery braucht eigene Einträge)');
  const gefiltert = neueDb();
  gefiltert.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES (?,?,?,?,?,?)`,
    ['c1', 'b', 'Ali', sicherung.phone, sicherung.revision, sicherung.updated_at]);
  // eine pauschale Herkunftsfilterung („eigene Einträge nie anwenden") ließe s2 weg:
  ok(zeile(gefiltert, 'customers', 'c1').phone === '222', 'S6 Gegenprobe: pauschale Herkunftsfilterung verlöre nach dem Wiederherstellen die Arbeit nach der Sicherung (222 statt 333)');
  // Fassung entscheidet richtig in BEIDEN Fällen: s2 (Fassung 3) > wiederhergestellt (2) → anwenden; Echo s1 (2) < lokal (3) → nicht.
  ok(JSON.parse(out[1].data).revision > Number(sicherung.revision) && JSON.parse(out[0].data).revision < 3,
    'S6 die Fassung trennt Wiederherstellung (neuer → anwenden) und Echo (älter → nicht anwenden) — ohne Herkunft und ohne Uhrzeit');
}
// ── S7 Fassung rückwärts → Fassungsprüfung eines Fernauftrags kann einen veralteten Stand durchlassen (ABA) ────────
{
  const db = neueDb(); const out: Change[] = [];
  db.run(`INSERT INTO customers (id, branch_id, first_name, phone, revision, updated_at) VALUES ('c1','b','Ali','111',1,'T0')`);
  lokal(db, 'customers', 'c1', { phone: '222' }, out);                 // Fassung 2 — PC2 öffnet die Maske hier (sieht 2)
  lokal(db, 'customers', 'c1', { phone: '333' }, out);                 // Fassung 3 — Primary ändert weiter
  anwenden(db, [out[0]]);                                              // Echo → Fassung wieder 2
  const live = Number(zeile(db, 'customers', 'c1').revision);
  const pruefung = /if \(now !== expected\) \{\s*throw new CommandRejected\(\s*'RECORD_CHANGED'/.test(src('src/core/bridge/financial-commands.ts'));
  ok(pruefung && live === 2, 'S7 BEFUND nach dem Echo steht die Fassung wieder auf 2: ein PC2-Speichern mit „gesehen 2" besteht `assertRevision`, obwohl 333 dazwischen lag');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B2 Sync-Integritäts-Audit: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
