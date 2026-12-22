// Gescheitertes COMMIT / ROLLBACK in core/ledger/posting.ts (Owner 22.12.2026, v0.8.144). Run: node test/p1a/commit-rollback.test.ts
// Echte database.ts, echte Datei. ECHT = SQLite selbst lehnt ab oder nimmt zurück. GESTELLT = die Anweisung wirft (in sql.js nicht
// anders auslösbar). Die Geschäftswege dazu: test/agent-share/combined-save-failure.test.ts, Abschnitt H.
import { readFileSync } from 'node:fs';
import { aufPlatte, commitWirdAbgelehnt, datei, ende, lade, ok, platte, SQL, wirft, type Db } from '../agent-share/_echte-db.ts';

const D = await lade<typeof import('../../src/core/db/database.ts')>('src/core/db/database.ts');
await D.initDatabase();
const db = D.getDatabase() as unknown as Db;
const L = await lade<typeof import('../../src/core/ledger/posting.ts')>('src/core/ledger/posting.ts');
const T = await lade<typeof import('../../src/core/db/transaction-context.ts')>('src/core/db/transaction-context.ts');
const H = await lade<typeof import('../../src/core/db/transaction-health.ts')>('src/core/db/transaction-health.ts');
const S = await lade<typeof import('../../src/core/bridge/command-scheduler.ts')>('src/core/bridge/command-scheduler.ts');
const R = await lade<typeof import('../../src/core/bridge/command-registry.ts')>('src/core/bridge/command-registry.ts');
const sync = await lade<typeof import('../../src/core/sync/sync-service.ts')>('src/core/sync/sync-service.ts');

const FK = /FOREIGN KEY constraint failed/;
db.run('CREATE TABLE cx(id TEXT PRIMARY KEY)');
db.run("CREATE TRIGGER cx_weg BEFORE INSERT ON cx WHEN NEW.id = 'selbst-zurueck' BEGIN SELECT RAISE(ROLLBACK, 'sqlite rolled back'); END");
await D.saveDatabaseDurably();
const cx = (id: string): void => { D.getDatabase().run('INSERT INTO cx VALUES(?)', [id]); };
const werte = (): string => db.exec('SELECT id FROM cx ORDER BY rowid')[0]?.values.map((v) => v[0]).join() ?? '';
const kern = (): string => ['ledger_entries', 'audit_log', 'sync_changelog', 'document_sequences', 'cx'].map((t) => JSON.stringify(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)[0]?.values ?? [])).join('|');
const nummer = (): number => Number(db.exec('SELECT COALESCE(MAX(next_no),1) FROM ledger_sequence')[0].values[0][0]);
/** Läuft in SQLite noch eine Transaktion? Gefragt wird SQLite, nicht unser Zähler. */
const offen = (): boolean => { try { db.run('BEGIN'); } catch { return true; } db.run('ROLLBACK'); return false; };
let q = 0;
const buche = (): string => { const id = 'q' + (++q); L.postEntries([{ account: 'CASH', direction: 'DEBIT', amount: 5 }, { account: 'BANK', direction: 'CREDIT', amount: 5 }] as never, { occurredAt: '2026-12-22T10:00:00.000Z', sourceModule: 'BANK_TRANSFER', sourceId: id } as never); return id; };
const zeilen = (id: string): number => Number(db.exec('SELECT COUNT(*) FROM ledger_entries WHERE source_id=?', [id])[0].values[0][0]);
const klammer = (f: () => void): void => { L.beginLedgerTransaction(); try { f(); L.commitLedgerTransaction(); } catch (e) { L.rollbackLedgerTransaction(); throw e; } };
/** Danach muss Einfaches UND Gebuchtes wirklich ankommen — im Speicher, in der Datei und nach dem Öffnen der Datei. */
async function danachNormal(N: string): Promise<void> {
  ok(!offen() && T.transactionDepth() === 0 && !H.isTransactionUnhealthy(), `${N}: keine offene Transaktion, Zähler 0, nicht gesperrt`);
  const e = 'einfach-' + N; cx(e); await D.saveDatabase();
  ok(werte().includes(e) && aufPlatte('SELECT id FROM cx').some((x) => x[0] === e), `${N}: einfache Änderung bleibt und steht in der Datei`);
  let id = ''; klammer(() => { id = buche(); }); await D.saveDatabaseDurably();
  ok(zeilen(id) === 2 && Number(aufPlatte(`SELECT COUNT(*) FROM ledger_entries WHERE source_id='${id}'`)[0][0]) === 2, `${N}: Buchung danach genau einmal, gespeichert`);
}

// ── V · Der Fehler selbst, an reinem SQLite: ohne ROLLBACK geht der nächste Schreibvorgang beim Export verloren ──
{
  const d = new SQL.Database(); d.run('PRAGMA foreign_keys=ON; CREATE TABLE a(id TEXT PRIMARY KEY); CREATE TABLE b(a TEXT REFERENCES a(id) DEFERRABLE INITIALLY DEFERRED); CREATE TABLE c(x TEXT)');
  d.run("BEGIN; INSERT INTO b VALUES('fehlt')");
  ok(FK.test(await wirft(() => d.run('COMMIT'))) && /within a transaction/.test(await wirft(() => d.run('BEGIN'))), 'V ECHT: SQLite lehnt das COMMIT ab und lässt die Transaktion offen');
  d.run("INSERT INTO c VALUES('danach')"); d.export();
  ok((d.exec('SELECT * FROM c')[0]?.values ?? []).length === 0, 'V ECHT: ohne ROLLBACK verschwindet die nächste Änderung still'); d.close();
}

// ── 1 · ECHT: Klammer ──
{
  const vor = kern(), n = nummer(); const an = commitWirdAbgelehnt(db);
  const f = await wirft(() => klammer(() => { cx('weg'); buche(); })); an();
  ok(FK.test(f), `1 ECHT: der COMMIT-Fehler kommt unverändert an (${f})`); ok(kern() === vor && nummer() === n, '1 ECHT: Hauptbuch, Audit, Changelog, Nummern wie vorher');
  await danachNormal('1');
}
// ── 1b · ECHT: Aufrufer OHNE eigenes Zurückrollen ──
{ const vor = kern(); const an = commitWirdAbgelehnt(db); L.beginLedgerTransaction(); cx('weg'); const f = await wirft(() => L.commitLedgerTransaction()); an(); ok(FK.test(f) && kern() === vor, '1b ECHT: auch ohne catch des Aufrufers zurückgenommen'); await danachNormal('1b'); }
// ── 2 · ECHT: verschachtelt und mit Sicherungspunkt ──
{
  const vor = kern(); const an = commitWirdAbgelehnt(db);
  const f = await wirft(() => klammer(() => { cx('aussen'); klammer(() => { cx('innen'); buche(); }); ok(T.transactionDepth() === 1 && offen(), '2 ECHT: das innere Ende lässt die äußere Klammer offen'); }));
  an(); ok(FK.test(f) && kern() === vor, '2 ECHT: Äußeres und Inneres zusammen zurück'); await danachNormal('2');
  klammer(() => { cx('sp-a'); db.run('SAVEPOINT s'); cx('sp-b'); db.run('ROLLBACK TO s'); db.run('RELEASE s'); cx('sp-c'); });
  ok(/sp-a/.test(werte()) && !/sp-b/.test(werte()) && /sp-c/.test(werte()), '2 ECHT: Sicherungspunkt nimmt nur seinen Teil zurück');
  const v2 = kern(), a2 = commitWirdAbgelehnt(db); const g = await wirft(() => klammer(() => { db.run('SAVEPOINT s'); cx('sp-d'); db.run('RELEASE s'); })); a2();
  ok(FK.test(g) && kern() === v2, '2 ECHT: Freigegebenes im Sicherungspunkt fällt mit'); await danachNormal('2s');
}
// ── 3 · ECHT: die drei Buchungswege mit eigenem COMMIT (ohne Klammer) ──
{
  let id = ''; klammer(() => { id = buche(); }); const tx = String(db.exec('SELECT transaction_id FROM ledger_entries WHERE source_id=?', [id])[0].values[0][0]);
  for (const [N, f] of [['postEntries', () => { buche(); }], ['reverseSource', () => { L.reverseSource('BANK_TRANSFER' as never, id, '2026-12-22T11:00:00.000Z'); }], ['reverseTransaction', () => { L.reverseTransaction(tx, '2026-12-22T11:00:00.000Z'); }]] as Array<[string, () => void]>) {
    await D.saveDatabaseDurably(); const vor = kern(); const an = commitWirdAbgelehnt(db); const e = await wirft(f); an();
    ok(FK.test(e) && kern() === vor, `3 ECHT ${N}: Fehler gemeldet, nichts gebucht (${e})`); await danachNormal('3-' + N);
  }
}
// ── 4 · ECHT: eine fremde äußere Transaktion wird nicht angefasst ──
{
  const outer = T.enterTransaction(); db.run('BEGIN'); cx('fremd');
  const e = await wirft(() => klammer(() => { cx('innen'); throw new Error('inner failed'); }));
  ok(outer && e === 'inner failed' && offen() && /fremd/.test(werte()) && T.isRollbackOnly(), '4 ECHT: innerer Fehler rollt die fremde Transaktion nicht zurück, sie darf nur nicht mehr committen');
  T.resetTransactionContext(); db.run('ROLLBACK'); ok(!/fremd/.test(werte()), '4 ECHT: ihre Besitzerin nimmt sie zurück'); await danachNormal('4');
}
// ── 5 · ECHT: SQLite nimmt selbst zurück ──
{
  const vor = kern(); const e = await wirft(() => klammer(() => { cx('weg'); cx('selbst-zurueck'); }));
  ok(/sqlite rolled back/.test(e) && kern() === vor, `5 ECHT: automatisches Zurückrollen — ursprünglicher Fehler, keine Sperre (${e})`); await danachNormal('5');
}

// ── Gesperrt heißt: nichts schreibt, speichert, sendet oder nimmt PC2-Aufträge an ──
async function gesperrt(N: string, dateiVorher: string): Promise<void> {
  ok(H.isTransactionUnhealthy(), `${N}: gesperrt`); const n = platte.schreiben;
  ok(/restart required/.test(await wirft(() => cx('trotzdem'))), `${N}: Schreiben abgewiesen`);
  ok(/restart required/.test(await wirft(() => klammer(() => { cx('trotzdem'); }))) || !/trotzdem/.test(werte()), `${N}: neue Klammer schreibt nichts`);
  await D.saveDatabase(); ok(/restart required/.test(await wirft(() => D.saveDatabaseDurably())), `${N}: Speichern sagt Nein`);
  ok(platte.schreiben === n && readFileSync(datei).toString('base64') === dateiVorher, `${N}: Datei unberührt`);
  ok(/restart required/.test(await wirft(() => S.runExclusive(async () => 1))), `${N}: Warteschlange (Vorgänge und Sync) hält an`);
  let netz = 0; (globalThis as { fetch: unknown }).fetch = async () => { netz++; throw new TypeError('x'); };
  sync.setSyncConfig('http://test.invalid', 't'); await sync.syncNow().catch(() => {}); sync.setSyncConfig('', ''); ok(netz === 0, `${N}: Sync sendet nichts`);
  const r = await R.executeCommand('store.agents.get', {}, undefined); ok(r.kind !== 'ok', `${N}: PC2 bekommt keine Auskunft (${JSON.stringify(r).slice(0, 90)})`);
}
const neuStarten = async (): Promise<void> => { try { db.run('ROLLBACK'); } catch { /* keine offen */ } T.resetTransactionContext(); H.resetTransactionHealthForTest(); };
const stand = (): string => readFileSync(datei).toString('base64');

// ── 6 · ECHT: SQLite beendet mittendrin, der Fehler wird geschluckt, es geht ohne Klammer weiter ──
{
  await D.saveDatabaseDurably(); const d0 = stand();
  const e = await wirft(() => klammer(() => { cx('teil-a'); try { cx('selbst-zurueck'); } catch { /* geschluckt wie ein tolerierter Begleiteintrag */ } cx('teil-b'); }));
  ok(/cannot commit - no transaction is active/.test(e), `6 ECHT: kein Erfolg (${e})`); await gesperrt('6 ECHT', d0);
  ok(!aufPlatte('SELECT id FROM cx').some((x) => /^teil-/.test(String(x[0]))), '6 ECHT: die Teilwirkung erreicht die Datei nie');
  await neuStarten(); db.run("DELETE FROM cx WHERE id='teil-b'"); await danachNormal('6');
}

// ── 7–9 · GESTELLT ──
const stelle = (f: (sql: string, roh: (s: string, p?: unknown[]) => unknown) => boolean): (() => void) => {
  const roh = db.run; const r = (s: string, p?: unknown[]): unknown => roh.call(db, s, p);
  db.run = (sql: string, p?: unknown[]) => (f(sql, r) ? undefined : r(sql, p)); return () => { db.run = roh; };
};
{
  const vor = kern(); const aus = stelle((s, r) => { if (s !== 'COMMIT') return false; r('ROLLBACK'); throw new Error('disk I/O error'); });
  const e = await wirft(() => klammer(() => { cx('weg'); buche(); })); aus();
  ok(e === 'disk I/O error' && kern() === vor, `7 GESTELLT: COMMIT scheitert und SQLite nahm schon zurück — Fehler bleibt, keine Sperre (${e})`); await danachNormal('7');
}
for (const [N, tat, soll] of [
  ['8 COMMIT und ROLLBACK scheitern', () => klammer(() => { cx('weg'); }), 'commit failed'],
  ['8b eigener COMMIT (postEntries)', () => { buche(); }, 'commit failed'],
  ['8c Fehler im Vorgang, ROLLBACK scheitert', () => klammer(() => { cx('weg'); throw new Error('work failed'); }), 'work failed'],
  ['8d gescheiterter innerer Schritt, ROLLBACK scheitert', () => { L.beginLedgerTransaction(); T.markRollbackOnly('x'); L.commitLedgerTransaction(); }, 'inner step failed'],
] as Array<[string, () => void, string]>) {
  await D.saveDatabaseDurably(); const d0 = stand();
  const aus = stelle((s) => { if (s === 'COMMIT') throw new Error('commit failed'); if (s === 'ROLLBACK') throw new Error('rollback failed'); return false; });
  const e = await wirft(tat); aus();
  ok(e.includes(soll), `GESTELLT ${N}: gemeldet wird der ursprüngliche Fehler (${e})`); await gesperrt(`GESTELLT ${N}`, d0);
  await neuStarten(); await danachNormal(N);
}
// ── 10 · Ein VOR der Sperre vorgemerktes Speichern schreibt nichts mehr (v0.8.143: die Teilwirkung stand danach in der Datei) ──
for (const [N, teil] of [['10 ECHT Teilwirkung im Speicher', true], ['10b GESTELLT Transaktion offen', false]] as Array<[string, boolean]>) for (const weg of ['vorgemerkt', 'Beenden']) {
  await D.saveDatabaseDurably(); const vor = JSON.stringify(aufPlatte('SELECT id FROM cx')); const M = `${N}, ${weg}`;
  let frei: (() => void) | null = null, n = 0; platte.vorSchreiben = () => (++n === 1 ? new Promise<void>((r) => { frei = r; }) : undefined);
  const p = D.saveDatabase(); while (!frei) await new Promise((r) => setTimeout(r, 2));
  if (weg === 'vorgemerkt') void D.saveDatabase();
  if (teil) await wirft(() => klammer(() => { cx('teil-a'); try { cx('selbst-zurueck'); } catch { /* geschluckt */ } cx('teil-b'); }));
  else { const aus = stelle((s) => { if (s === 'COMMIT' || s === 'ROLLBACK') throw new Error(s + ' failed'); return false; }); await wirft(() => klammer(() => { cx('teil-b'); })); aus(); }
  ok(H.isTransactionUnhealthy() && /teil-b/.test(werte()), `${M}: gesperrt, die Teilwirkung steht im Speicher`);
  (frei as () => void)(); await p; if (weg === 'Beenden') await D.flushDatabase().catch(() => {}); await new Promise((r) => setTimeout(r, 40)); platte.vorSchreiben = null;
  ok(n === 1 && JSON.stringify(aufPlatte('SELECT id FROM cx')) === vor, `${M}: kein weiteres Speichern, keine Teilbuchung in der Datei (${n})`);
  ok(/restart required/.test(await wirft(() => D.saveDatabaseDurably())), `${M}: nichts meldet sich als gespeichert`);
  await neuStarten(); db.run("DELETE FROM cx WHERE id LIKE 'teil-%'"); await danachNormal(M);
}
// ── 11 · Vorbereitete Befehle: geprüft beim Ausführen, auch wenn sie vor der Sperre vorbereitet wurden ──
{
  type St = { run(p?: unknown[]): void; bind(p: unknown[]): boolean; step(): boolean; get(p?: unknown[]): unknown; getAsObject(p?: unknown[]): unknown; free(): void };
  const prep = (sql: string): St => (D.getDatabase() as unknown as { prepare(s: string): St }).prepare(sql);
  let st = prep('INSERT INTO cx VALUES(?)'); st.run(['prep-gut']);
  ok(/prep-gut/.test(werte()), '11 ohne Sperre läuft ein vorbereiteter Befehl wie bisher');
  klammer(() => { st.run(['prep-klammer']); }); ok(/prep-klammer/.test(werte()), '11 …auch in einer Klammer');
  await wirft(() => klammer(() => { st.run(['prep-weg']); throw new Error('x'); })); ok(!/prep-weg/.test(werte()), '11 …und fällt mit ihr zurück');
  await D.saveDatabaseDurably(); st = prep('INSERT INTO cx VALUES(?)');   // ein Export schließt alte Befehle — also danach neu, noch vor der Sperre
  const aus = stelle((s) => { if (s === 'COMMIT' || s === 'ROLLBACK') throw new Error(s + ' failed'); return false; }); await wirft(() => klammer(() => { cx('weg'); })); aus();
  const vor = werte();
  for (const [wann, s] of [['vor', st], ['nach', prep('INSERT INTO cx VALUES(?)')]] as Array<[string, St]>) {
    const wege: Array<[string, () => unknown]> = [['run', () => s.run(['p'])], ['step', () => { s.bind(['p']); return s.step(); }], ['get', () => s.get(['p'])], ['getAsObject', () => s.getAsObject(['p'])]];
    for (const [w, f] of wege) ok(/restart required/.test(await wirft(f)) && werte() === vor, `11 ${wann} der Sperre vorbereitet, ${w}: abgewiesen, nichts geschrieben`);
  }
  const lies = prep('SELECT COUNT(*) FROM cx'); ok(lies.step(), '11 Lesen bleibt möglich'); lies.free(); st.free();
  await neuStarten(); await danachNormal('11');
}
// ── 9 · Der gute Weg bleibt: ein COMMIT, kein ROLLBACK, genau ein Speichern ──
{
  await D.saveDatabaseDurably(); const sqls: string[] = []; const aus = stelle((s) => { if (/^(BEGIN|COMMIT|ROLLBACK)/.test(s)) sqls.push(s); return false; }); const n = platte.schreiben;
  klammer(() => { klammer(() => { cx('gut'); }); }); aus(); await D.flushDatabase();
  ok(sqls.join() === 'BEGIN,COMMIT' && platte.schreiben === n + 1 && /gut/.test(werte()), `9 guter Weg unverändert (${sqls.join()}, ${platte.schreiben - n} Speichern)`);
}
ende('COMMIT-ROLLBACK');
