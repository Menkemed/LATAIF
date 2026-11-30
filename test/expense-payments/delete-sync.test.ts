// ════════════════════════════════════════════════════════════════════════════
// v0.8.118 — Zahlungen einer gelöschten Ausgabe werden dem Abgleich gemeldet; ein spätes oder wiederholtes
// Einspielen bringt sie nicht zurück. Befund: EXP-2026-000033 (25.11.2026) — Zahlung blieb ohne Ausgabe.
// Echtes Schema, echte Wege (createExpense/deleteExpense, applySyncChange), echte Buchungen.
// Run: node test/expense-payments/delete-sync.test.ts
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@tauri-apps/api/core') return { url: pathToFileURL(resolvePath(repo, 'test/bridge/_tauri-shim.ts')).href, shortCircuit: true };
    if (specifier === '@/core/db/database' || specifier === '../db/database.ts') return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    if ((specifier === './database' || specifier === '../db/database') && context.parentURL) return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    if (specifier === '../auth/auth' && context.parentURL && context.parentURL.includes('/db/helpers')) return { url: pathToFileURL(resolvePath(repo, 'test/sync/_auth-shim.ts')).href, shortCircuit: true };
    if (specifier.startsWith('@/')) { const p = resolvePath(repo, 'src', specifier.slice(2)); return { url: pathToFileURL(existsSync(p) ? p : p + '.ts').href, shortCircuit: true }; }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);
const store = new Map<string, string>([
  ['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-test' })],
  ['lataif_sync_url', 'http://127.0.0.1:9/sync'], ['lataif_sync_token', 'test-token'],
]);
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); } };
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage };

const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });
const { setTestDatabase } = await import('../sync/_db-shim.ts');
const { tauriState } = await import('../bridge/_tauri-shim.ts');
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } = await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest } = await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const { SKU_SEQUENCES_DDL } = await import('../../src/core/products/sku-sequence.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');
const { applyMediaSchema } = await import('../../src/core/db/media-schema.ts');
const { useExpenseStore } = await import('../../src/stores/expenseStore.ts');
const { applySyncChange } = await import('../../src/core/sync/apply-change.ts');
const { deleteExpensePaymentsTracked } = await import('../../src/core/finance/expense-payment-delete.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const NOW = '2026-11-10T10:00:00.000Z';
interface Db { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }> }
const rows = (db: Db, sql: string, p: unknown[] = []) => { const r = db.exec(sql, p)[0]; return r ? r.values.map((v) => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))) : []; };
const n = (db: Db, sql: string, p: unknown[] = []) => Number(db.exec(sql, p)[0]?.values?.[0]?.[0] ?? 0);
const MIGRATIONS = (() => { const d = src('src/core/db/database.ts'); const a = d.indexOf('const migrations: string[] = ['); return [...d.slice(a, d.indexOf('\n  ];', a)).matchAll(/`([^`]*)`/g)].map((m) => m[1]); })();

function freshDb(aktiv = true): Db {
  resetDurabilityStateForTest(); resetTransactionHealthForTest();
  const db = new SQL.Database() as unknown as Db;
  db.run(src('src/core/db/schema.sql'));
  for (const s of MIGRATIONS) { try { db.run(s); } catch { /* schon da */ } }
  for (const s of A1_UPGRADE_SQL) { try { db.run(s); } catch { /* schon da */ } }
  db.run(COMMAND_LEDGER_DDL); db.run(COMMAND_LEDGER_INDEX); db.run(SKU_SEQUENCES_DDL);
  db.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  applyMediaSchema(db as never);
  if (aktiv) { setTestDatabase(db as never); installWriteGuard(db as never); tauriState.reset(); }
  return db;
}
const saldo = (db: Db, acc?: string) => Math.round(n(db, `SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),0) FROM ledger_entries${acc ? ' WHERE account = ?' : ''}`, acc ? [acc] : []) * 1000) / 1000;
const verwaist = (db: Db) => n(db, 'SELECT COUNT(*) FROM expense_payments p LEFT JOIN expenses e ON e.id = p.expense_id WHERE e.id IS NULL');
/** Den Ausgangskorb eines Rechners als Server-Historie lesen (Reihenfolge = Protokoll). */
const historie = (db: Db) => rows(db, "SELECT table_name, record_id, action, data FROM sync_changelog WHERE table_name IN ('expenses','expense_payments') ORDER BY id")
  .map((r) => ({ table_name: String(r.table_name), record_id: String(r.record_id), action: String(r.action), data: String(r.data || '{}') }));
const einspielen = (ziel: Db, h: ReturnType<typeof historie>) => { for (const c of h) applySyncChange(ziel as never, c as never); };

// ── 1 Den Fehler nachstellen (Historie wie vor v0.8.118: Zahlung gelöscht, aber nicht gemeldet) ──
{
  const A = freshDb();
  const e = useExpenseStore.getState().createExpense({ category: 'Miscellaneous', amount: 180, paymentMethod: 'bank', expenseDate: '2026-11-10', description: 'Test' } as never);
  const zahlung = String(rows(A, 'SELECT id FROM expense_payments WHERE expense_id = ?', [e.id])[0]?.id);
  ok(!!zahlung && saldo(A, 'BANK') === -180, `1 Ausgabe mit Sofortzahlung angelegt (Bank −180)`);
  const h = historie(A);
  // so sah der Löschweg vorher aus: Zahlung weg, nur „Ausgabe gelöscht" gemeldet
  const alt = [...h, { table_name: 'expenses', record_id: e.id, action: 'delete', data: '{}' }];
  const B = freshDb(false);
  einspielen(B, alt);
  ok(verwaist(B) === 1, `1 NACHGESTELLT: mit der alten Historie bleibt beim Einspielen eine Zahlung ohne Ausgabe (${verwaist(B)})`);
}

// ── 2 Mit der Korrektur: echter Löschweg meldet jede Zahlung, vor der Ausgabe ──
{
  const A = freshDb();
  const e = useExpenseStore.getState().createExpense({ category: 'Miscellaneous', amount: 180, paymentMethod: 'bank', expenseDate: '2026-11-10', description: 'Test' } as never);
  const vorBuchungen = n(A, 'SELECT COUNT(*) FROM ledger_entries');
  const vorH = historie(A).length;
  useExpenseStore.getState().deleteExpense(e.id);
  const h = historie(A);
  const neu = h.slice(vorH);
  ok(neu.length === 2 && neu[0].table_name === 'expense_payments' && neu[0].action === 'delete' && neu[1].table_name === 'expenses' && neu[1].action === 'delete',
    `2 Löschweg meldet: Zahlung gelöscht, dann Ausgabe gelöscht (${neu.map((x) => x.table_name + ':' + x.action).join(', ')})`);
  ok(n(A, 'SELECT COUNT(*) FROM expense_payments WHERE expense_id = ?', [e.id]) === 0 && verwaist(A) === 0, '2 lokal: keine Zahlung, nichts verwaist');
  ok(saldo(A) === 0 && saldo(A, 'BANK') === 0 && n(A, 'SELECT COUNT(*) FROM ledger_entries') === vorBuchungen * 2,
    `2 Rückbuchung wie bisher: genau gespiegelt (${vorBuchungen} → ${n(A, 'SELECT COUNT(*) FROM ledger_entries')} Buchungen), Bank wieder 0, Gesamt 0`);
  ok(n(A, "SELECT COUNT(*) FROM audit_log WHERE entity_type = 'expense_payments' AND action_type = 'DELETE'") === 1, '2 Audit: das Löschen der Zahlung ist vermerkt');
  // Einspielen: frisch, wiederholt, gestückelt (spät), Echo auf den Rechner, der gelöscht hat
  const B = freshDb(false); einspielen(B, h); ok(verwaist(B) === 0 && n(B, 'SELECT COUNT(*) FROM expense_payments') === 0, '2 neuer Rechner spielt alles ein: keine Zahlung, nichts verwaist');
  einspielen(B, h); einspielen(B, h); ok(verwaist(B) === 0 && n(B, 'SELECT COUNT(*) FROM expense_payments') === 0, '2 wiederholtes Einspielen (3×): bleibt gelöscht');
  const C = freshDb(false); einspielen(C, h.slice(0, vorH)); ok(n(C, 'SELECT COUNT(*) FROM expense_payments') === 1, '2 gestückelt: zuerst nur das Anlegen …');
  einspielen(C, h.slice(vorH)); ok(verwaist(C) === 0 && n(C, 'SELECT COUNT(*) FROM expense_payments') === 0, '2 … das Löschen kommt später: am Ende gelöscht');
  einspielen(A as never, h); ok(verwaist(A) === 0 && n(A, 'SELECT COUNT(*) FROM expense_payments') === 0, '2 eigenes Echo nach dem Löschen (der Befund vom 25.11.): bleibt gelöscht');
}

// ── 3 Rückgängig bei Fehler: scheitert die Meldung, ist nichts gelöscht ──
{
  const A = freshDb();
  const e = useExpenseStore.getState().createExpense({ category: 'Miscellaneous', amount: 50, paymentMethod: 'cash', expenseDate: '2026-11-10', description: 'Test' } as never);
  const vorBuchungen = n(A, 'SELECT COUNT(*) FROM ledger_entries'), vorCl = n(A, 'SELECT COUNT(*) FROM sync_changelog');
  A.run('ALTER TABLE sync_changelog RENAME TO sync_changelog_weg');      // Meldung muss scheitern
  let fehler = '';
  try { useExpenseStore.getState().deleteExpense(e.id); } catch (err) { fehler = String((err as Error).message); }
  A.run('ALTER TABLE sync_changelog_weg RENAME TO sync_changelog');
  ok(!!fehler && n(A, 'SELECT COUNT(*) FROM expenses WHERE id = ?', [e.id]) === 1 && n(A, 'SELECT COUNT(*) FROM expense_payments WHERE expense_id = ?', [e.id]) === 1,
    `3 Meldung scheitert → Löschen zurückgerollt: Ausgabe und Zahlung noch da (${fehler.slice(0, 50)})`);
  ok(n(A, 'SELECT COUNT(*) FROM ledger_entries') === vorBuchungen && n(A, 'SELECT COUNT(*) FROM sync_changelog') === vorCl && saldo(A, 'CASH') === -50,
    '3 keine halbe Rückbuchung, kein Protokolleintrag, Kasse unverändert');
  // Hilfsfunktion allein: Sicherungspunkt rollt nur ihren Teil zurück
  A.run('BEGIN');
  A.run('ALTER TABLE sync_changelog RENAME TO sync_changelog_weg');
  let f2 = ''; try { deleteExpensePaymentsTracked(e.id); } catch (err) { f2 = String((err as Error).message); }
  A.run('ALTER TABLE sync_changelog_weg RENAME TO sync_changelog');
  const nochDa = n(A, 'SELECT COUNT(*) FROM expense_payments WHERE expense_id = ?', [e.id]);
  A.run('COMMIT');
  ok(!!f2 && nochDa === 1, '3 innerhalb einer laufenden Transaktion: nur der eigene Teil zurück, Zahlung bleibt');
  useExpenseStore.getState().deleteExpense(e.id);
  ok(n(A, 'SELECT COUNT(*) FROM expense_payments WHERE expense_id = ?', [e.id]) === 0 && saldo(A, 'CASH') === 0 && saldo(A) === 0, '3 zweiter Versuch gelingt: alles gelöscht, Kasse 0, keine doppelte Rückbuchung');
}

// ── 4 Alle vier Löschwege nutzen die gemeinsame Funktion; Rückbuchungen unverändert ──
{
  const roh = (p: string) => (src(p).match(/DELETE FROM expense_payments WHERE expense_id/g) || []).length;
  ok(['src/stores/expenseStore.ts', 'src/stores/orderStore.ts', 'src/stores/repairStore.ts'].every((p) => roh(p) === 0),
    '4 kein Löschen von Zahlungen mehr ohne Meldung (Ausgaben, Aufträge, Reparaturen)');
  const nutzt = (p: string) => (src(p).match(/deleteExpensePaymentsTracked\(/g) || []).length;
  ok(nutzt('src/stores/expenseStore.ts') === 1 && nutzt('src/stores/orderStore.ts') === 2 && nutzt('src/stores/repairStore.ts') === 1,
    '4 die vier Wege rufen die gemeinsame Funktion (Ausgabe löschen, Auftragsposition, Auftrag, Reparaturzeile)');
  // Rückbuchungen: in allen vier Dateien dieselben Aufrufe wie im Stand v0.8.117 (geändert ist nur das Löschen)
  const { execFileSync } = await import('node:child_process');
  const zahl = (t: string, re: RegExp) => (t.match(re) || []).length;
  const gleichWieVorher = ['src/stores/expenseStore.ts', 'src/stores/orderStore.ts', 'src/stores/repairStore.ts'].every((p) => {
    const alt = execFileSync('git', ['show', 'v0.8.117:' + p], { cwd: repo, encoding: 'utf8' }), neu = src(p);
    return [/reverseSource\(/g, /hasReversalFor\(/g, /cancelOrderLineExpense\(/g, /restoreSupplierCreditUsage\(/g, /reverseOwnWork\(/g].every((re) => zahl(alt, re) === zahl(neu, re));
  });
  ok(gleichWieVorher, '4 Rückbuchungslogik unverändert (dieselben Rückbuchungs-Aufrufe wie v0.8.117)');
  ok(/trackChange\('expense_payments', payId, 'delete', \{\}\)/.test(src('src/core/production/production-house.ts')) && /trackDelete\('expense_payments', payId\)/.test(src('src/core/partners/item-participation-house.ts')),
    '4 Produktion und Partner-Beteiligung meldeten schon vorher jede Zahlung (unverändert)');
}

// ── 5 Auftrag löschen: EINE Transaktion — scheitert eine Abgleich-Meldung, bleibt ALLES wie vorher ──
{
  const { useOrderStore } = await import('../../src/stores/orderStore.ts');
  const A = freshDb();
  const einfuegen = (t: string, v: Record<string, unknown>) => {
    const info = A.exec(`PRAGMA table_info(${t})`)[0].values.map((x) => ({ name: String(x[1]), type: String(x[2] ?? ''), notnull: Number(x[3]) === 1, dflt: x[4], pk: Number(x[5]) > 0 }));
    const d: Record<string, unknown> = { ...v };
    for (const c of info) if (c.notnull && c.dflt === null && !c.pk && d[c.name] === undefined) d[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : (/_at$|date/i.test(c.name) ? NOW : '');
    const k = Object.keys(d).filter((x) => info.some((c) => c.name === x));
    A.run(`INSERT INTO ${t} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, k.map((x) => d[x]));
  };
  const e = useExpenseStore.getState().createExpense({ category: 'Inventory', amount: 300, payNow: false, expenseDate: '2026-11-10', description: 'Order cost', relatedModule: 'order', relatedEntityId: 'ord-1' } as never);
  einfuegen('orders', { id: 'ord-1', branch_id: 'branch-main', order_number: 'ORD-T-1', status: 'ORDERED', created_at: NOW, updated_at: NOW });
  einfuegen('order_lines', { id: 'ol-1', order_id: 'ord-1', expense_id: e.id, created_at: NOW, updated_at: NOW });
  const stand = () => JSON.stringify({
    o: n(A, "SELECT COUNT(*) FROM orders WHERE id='ord-1'"), l: n(A, "SELECT COUNT(*) FROM order_lines WHERE order_id='ord-1'"),
    e: rows(A, 'SELECT status FROM expenses WHERE id = ?', [e.id]), p: n(A, 'SELECT COUNT(*) FROM expense_payments WHERE expense_id = ?', [e.id]), b: n(A, 'SELECT COUNT(*) FROM ledger_entries'),
    s: rows(A, "SELECT account, ROUND(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),3) v FROM ledger_entries GROUP BY account ORDER BY account"),
    c: n(A, 'SELECT COUNT(*) FROM sync_changelog'),
  });
  const vor = stand();
  const gesamtVor = saldo(A);
  A.run('ALTER TABLE sync_changelog RENAME TO sync_changelog_weg');
  let fehler = '';
  try { useOrderStore.getState().deleteOrder('ord-1'); } catch (err) { fehler = String((err as Error).message); }
  A.run('ALTER TABLE sync_changelog_weg RENAME TO sync_changelog');
  ok(!!fehler && !/cannot be deleted/.test(fehler) && stand() === vor, `5 Auftrag löschen, Meldung scheitert → Fehler statt stillem Weitermachen; Auftrag, Position, Ausgabe (Status), Buchungen, Salden und Protokoll unverändert (${fehler.slice(0, 60)})`);
  ok(saldo(A) === gesamtVor && n(A, "SELECT COUNT(*) FROM ledger_entries WHERE reverses_entry_id IS NOT NULL") === 0, '5 keine Gegenbuchung ohne Löschung');
  useOrderStore.getState().deleteOrder('ord-1');
  const quellen = rows(A, "SELECT account, ROUND(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),3) v FROM ledger_entries WHERE source_id = ? GROUP BY account", [e.id]);
  ok(n(A, "SELECT COUNT(*) FROM orders WHERE id='ord-1'") === 0 && n(A, 'SELECT COUNT(*) FROM expenses WHERE id = ?', [e.id]) === 0 && quellen.every((q) => Number(q.v) === 0) && n(A, 'SELECT COUNT(*) FROM expense_payments WHERE expense_id = ?', [e.id]) === 0 && saldo(A) === gesamtVor,
    `5 zweiter Versuch: Auftrag und Ausgabe weg, Gegenbuchung genau einmal (je Konto netto 0) (${JSON.stringify(quellen)})`);
}

console.log(`\nexpense-payment delete-sync: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
console.log('EXPENSE_PAYMENT_DELETE_SYNC_PROVED');
process.exit(0);
