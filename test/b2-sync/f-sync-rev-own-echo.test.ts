// F-SYNC-REV — ein eigenes, älteres Echo darf die Fassung eines Kopfes nicht senken (Befund 16.12.: orders 24 → 21).
// Die Fassung steigt auch durch Positions-Trigger (order_lines → orders), ohne eigenen Changelog-Eintrag für den Kopf.
// Run: node test/b2-sync/f-sync-rev-own-echo.test.ts   (Negativkontrolle mit altem Code: FSR_NEG=1 → muss scheitern)
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });
const { decideOwnEcho, claimOwnEcho, keepRevisionForOwnEcho } = await import(pathToFileURL(resolvePath(repo, 'src/core/sync/own-echo.ts')).href) as typeof import('../../src/core/sync/own-echo.ts');

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

// Schema wie database.ts (nur die beteiligten Spalten/Trigger): Kopf mit Fassung, Positionen erhöhen sie, Ausgangskorb.
function neueDb(data?: Uint8Array) {
  const db = new SQL.Database(data);
  if (!data) {
    db.run(`CREATE TABLE orders (id TEXT PRIMARY KEY, notes TEXT, revision INTEGER NOT NULL DEFAULT 1)`);
    db.run(`CREATE TRIGGER trg_orders_revision AFTER UPDATE ON orders FOR EACH ROW WHEN NEW.revision = OLD.revision
            BEGIN UPDATE orders SET revision = OLD.revision + 1 WHERE id = NEW.id; END`);
    db.run(`CREATE TABLE order_lines (id TEXT PRIMARY KEY, order_id TEXT, cost REAL)`);
    db.run(`CREATE TRIGGER trg_ol_ins AFTER INSERT ON order_lines FOR EACH ROW BEGIN UPDATE orders SET revision = revision + 1 WHERE id = NEW.order_id; END`);
    db.run(`CREATE TRIGGER trg_ol_upd AFTER UPDATE ON order_lines FOR EACH ROW BEGIN UPDATE orders SET revision = revision + 1 WHERE id = NEW.order_id; END`);
    db.run(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
    db.run(`CREATE TABLE sync_changelog (id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT, record_id TEXT, action TEXT, data TEXT,
            synced INTEGER DEFAULT 0, echo_pending INTEGER DEFAULT 0, change_id TEXT)`);
  }
  return db;
}
const rev = (db: InstanceType<typeof SQL.Database>, id = 'o1') => Number(db.exec(`SELECT revision FROM orders WHERE id = ?`, [id])[0]?.values?.[0]?.[0]);
const log = (db: InstanceType<typeof SQL.Database>, t: string, r: string, a: string, d: unknown, cid: string | null, pending = 0) =>
  db.run(`INSERT INTO sync_changelog (table_name, record_id, action, data, synced, echo_pending, change_id) VALUES (?, ?, ?, ?, 1, ?, ?)`,
    [t, r, a, JSON.stringify(d), pending, cid]);
/** Wendet an wie sync-service (in einer Transaktion): eigenes überholtes Echo → übersprungen, sonst Upsert; eigenes aktuelles Echo hält die Fassung. */
function pull(db: InstanceType<typeof SQL.Database>, c: { table_name: string; record_id: string; action: string; data: string; change_id?: string | null }, historisch = false) {
  db.run('BEGIN');
  const halten = process.env.FSR_NEG ? null : keepRevisionForOwnEcho(db as never, c, c.data);   // wie sync-service: vor der Entscheidung
  const urteil = historisch ? claimOwnEcho(db as never, c) : decideOwnEcho(db as never, c, c.data);
  if (urteil !== 'own-superseded' && c.table_name === 'orders') {
    const d = JSON.parse(c.data);
    db.run(`INSERT INTO orders (id, notes, revision) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET notes = excluded.notes, revision = excluded.revision`, [d.id, d.notes, d.revision]);
    halten?.();
  }
  db.run('COMMIT');
  return urteil;
}

// Ausgangslage: Kopf Fassung 21, eigener Eintrag (Kennung) mit 21 geschoben; danach 3 Positionsänderungen → 24.
function lage() {
  const db = neueDb();
  db.run(`INSERT INTO orders (id, notes, revision) VALUES ('o1', 'a', 21)`);
  log(db, 'orders', 'o1', 'update', { id: 'o1', notes: 'a', revision: 21 }, 'cid-21');
  db.run(`INSERT INTO order_lines VALUES ('l1', 'o1', 4)`); log(db, 'order_lines', 'l1', 'insert', { id: 'l1' }, 'cid-l1a');
  db.run(`UPDATE order_lines SET cost = 4 WHERE id = 'l1'`); log(db, 'order_lines', 'l1', 'update', { id: 'l1' }, 'cid-l1b');
  db.run(`UPDATE order_lines SET cost = 4 WHERE id = 'l1'`); log(db, 'order_lines', 'l1', 'update', { id: 'l1' }, 'cid-l1c');
  return db;
}
const echo21 = { table_name: 'orders', record_id: 'o1', action: 'update', data: JSON.stringify({ id: 'o1', notes: 'a', revision: 21 }), change_id: 'cid-21' };

console.log('F-SYNC-REV: eigenes Echo senkt die Fassung nicht');
{
  const db = lage();
  ok(rev(db) === 24, `Ausgangslage: Positionen haben die Fassung auf 24 erhöht (${rev(db)})`);
  const u = pull(db, echo21);
  const notes = String(db.exec(`SELECT notes FROM orders WHERE id = 'o1'`)[0]?.values?.[0]?.[0]);
  ok(u === 'own-current' && rev(db) === 24 && notes === 'a', `1 eigenes Echo mit Fassung 21: angewendet wie bisher, Fassung bleibt 24 (${u}, ${rev(db)}, ${notes})`);
  // 2 — der Schutz vor veralteten Änderungen hält: wer 21 gesehen hat, ist veraltet; 24 bleibt die einzige gültige Fassung.
  ok(rev(db) !== 21, '2 eine veraltete Ansicht (21) passt nicht mehr zur Fassung — Sperre bleibt wirksam');
  // 6 — wiederholtes Echo (erneuter Pull desselben Stapels) und „Neustart" (Datei neu geöffnet).
  const u2 = pull(db, echo21);
  const db2 = neueDb(db.export());
  const u3 = pull(db2, echo21);
  ok(rev(db) === 24 && rev(db2) === 24, `6 wiederholtes Echo und nach Neustart: weiter 24 (${u2}/${u3}, ${rev(db)}/${rev(db2)})`);
}
{
  // Feldwerte: eine spätere eigene Feldänderung (Kennung cid-25) überholt das alte Echo 21 — es wird übersprungen, der neuere
  // Wert bleibt; das Echo der neuesten Änderung trägt denselben Inhalt und senkt die Fassung nicht.
  const db = lage();
  db.run(`UPDATE orders SET notes = 'b' WHERE id = 'o1'`);   // Trigger → 25
  log(db, 'orders', 'o1', 'update', { id: 'o1', notes: 'b', revision: 25 }, 'cid-25');
  db.run(`UPDATE order_lines SET cost = 3 WHERE id = 'l1'`);   // Position → 26
  const notesJetzt = () => String(db.exec(`SELECT notes FROM orders WHERE id = 'o1'`)[0]?.values?.[0]?.[0]);
  const u1 = pull(db, echo21);
  ok(u1 === 'own-superseded' && notesJetzt() === 'b' && rev(db) === 26, `Feld: altes eigenes Echo 21 überschreibt den neueren Wert nicht (${u1}, ${notesJetzt()}, ${rev(db)})`);
  const u2 = pull(db, { table_name: 'orders', record_id: 'o1', action: 'update', data: JSON.stringify({ id: 'o1', notes: 'b', revision: 25 }), change_id: 'cid-25' });
  ok(u2 === 'own-current' && notesJetzt() === 'b' && rev(db) === 26, `Feld: Echo der neuesten eigenen Änderung — Wert gleich, Fassung bleibt 26 (${u2}, ${notesJetzt()}, ${rev(db)})`);
  const u3 = pull(db, echo21); const db2 = neueDb(db.export()); const u4 = pull(db2, echo21);
  const n2 = String(db2.exec(`SELECT notes FROM orders WHERE id = 'o1'`)[0]?.values?.[0]?.[0]);
  ok(u3 === 'own-superseded' && u4 === 'own-superseded' && notesJetzt() === 'b' && n2 === 'b' && rev(db2) === 26, `Feld: altes Echo erneut und nach Neustart weiter übersprungen (${u3}/${u4}, ${n2}, ${rev(db2)})`);
}
{
  const db = lage();
  db.run(`UPDATE orders SET revision = 21 WHERE id = 'o1'`);   // gleiche Fassung wie das Echo
  const u = pull(db, echo21);
  ok(u === 'own-current' && rev(db) === 22, `eigenes Echo mit GLEICHER Fassung: wie bisher angewendet, Trigger erhöht wie bisher (${u}, ${rev(db)})`);
}
{
  // 5 — fremde Änderung (unbekannte Kennung): wird wie bisher angewendet, auch mit höherer Fassung.
  const db = lage();
  const fremd = { table_name: 'orders', record_id: 'o1', action: 'update', data: JSON.stringify({ id: 'o1', notes: 'fremd', revision: 30 }), change_id: 'cid-fremd' };
  const u = pull(db, fremd);
  const notes = String(db.exec(`SELECT notes FROM orders WHERE id = 'o1'`)[0]?.values?.[0]?.[0]);
  ok(u === 'unproven' && notes === 'fremd' && rev(db) === 30, `5 fremde Änderung wird angewendet (${u}, ${notes}, ${rev(db)})`);
  // fremd mit NIEDRIGERER Fassung: unverändert wie bisher (kein neues Verwerfen fremder Einträge)
  const db3 = lage();
  const u3 = pull(db3, { ...fremd, change_id: 'cid-fremd2', data: JSON.stringify({ id: 'o1', notes: 'alt-fremd', revision: 5 }) });
  ok(u3 === 'unproven', `5 fremde Änderung mit niedrigerer Fassung: Entscheidung unverändert „unproven" (${u3})`);
}
{
  // Historischer Weg (B2.1a, ohne Kennung): dieselbe Regel.
  const db = neueDb();
  db.run(`INSERT INTO orders (id, notes, revision) VALUES ('o1', 'a', 21)`);
  const d = JSON.stringify({ id: 'o1', notes: 'a', revision: 21 });
  db.run(`INSERT INTO sync_changelog (table_name, record_id, action, data, synced, echo_pending, change_id) VALUES ('orders','o1','update',?,1,1,NULL)`, [d]);
  db.run(`INSERT INTO order_lines VALUES ('l1', 'o1', 4)`);
  const u = pull(db, { table_name: 'orders', record_id: 'o1', action: 'update', data: d, change_id: null }, true);
  ok(rev(db) === 22, `historisches eigenes Echo (ohne Kennung): Fassung 22 bleibt (${u}, ${rev(db)})`);
}
{
  // Ohne Fassungsspalte und bei Löschung: unverändert.
  const db = neueDb();
  db.run(`INSERT INTO settings VALUES ('k', 'v')`);
  log(db, 'settings', 'k', 'update', { key: 'k', value: 'v', revision: 1 }, 'cid-s');
  const u = decideOwnEcho(db as never, { table_name: 'settings', record_id: 'k', action: 'update', data: JSON.stringify({ key: 'k', value: 'v', revision: 1 }), change_id: 'cid-s' });
  const dbd = lage();
  log(dbd, 'orders', 'o1', 'delete', { id: 'o1' }, 'cid-del');
  const ud = decideOwnEcho(dbd as never, { table_name: 'orders', record_id: 'o1', action: 'delete', data: JSON.stringify({ id: 'o1' }), change_id: 'cid-del' });
  ok(u === 'own-current' && ud === 'own-current', `Tabelle ohne Fassung / Löschung: wie bisher (${u}/${ud})`);
}

console.log(`\nF-SYNC-REV OWN ECHO: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
