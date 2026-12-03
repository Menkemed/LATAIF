// Kunde ohne Nachnamen (03.12.2026): Anlegen am Primary und über customers.create (PC2), Anzeigename.
// Run: node test/customer-name/optional-last-name.test.ts
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@/core/db/database') {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    }
    if ((specifier === './database' || specifier === '../db/database') && context.parentURL) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_db-shim.ts')).href, shortCircuit: true };
    }
    if (specifier === '../auth/auth' && context.parentURL && context.parentURL.includes('/db/helpers')) {
      return { url: pathToFileURL(resolvePath(repo, 'test/sync/_auth-shim.ts')).href, shortCircuit: true };
    }
    if (specifier.startsWith('@/')) {
      const p = resolvePath(repo, 'src', specifier.slice(2));
      return { url: pathToFileURL(existsSync(p) ? p : p + '.ts').href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);

const store = new Map<string, string>([
  ['lataif_sync_url', 'https://primary.local'],
  ['lataif_sync_token', 'tok'],
  ['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-test' })],
]);
const storage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
};
(globalThis as { localStorage?: unknown }).localStorage = storage;
(globalThis as { window?: unknown }).window = { localStorage: storage };

const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: (f: string) => resolvePath(repo, 'node_modules/sql.js/dist', f) });

const { setTestDatabase } = await import('../sync/_db-shim.ts');
const { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX, lookupCommand, commandCount } =
  await import('../../src/core/bridge/command-ledger.ts');
const { resetDurabilityStateForTest, isDurabilityDegraded } =
  await import('../../src/core/bridge/durability-state.ts');
const { resetTransactionHealthForTest } = await import('../../src/core/db/transaction-health.ts');
const { installWriteGuard } = await import('../../src/core/db/write-guard.ts');
const {
  runCustomerCreate, runCustomerUpdate, parseCustomerCreate, parseCustomerUpdate, CustomerPayloadError,
} = await import('../../src/core/bridge/customer-commands.ts');
const registry = await import('../../src/core/bridge/command-registry.ts');
await import('../../src/core/bridge/read-commands.ts');
await import('../../src/core/bridge/invoice-command.ts');
await import('../../src/core/bridge/return-commands.ts');
await import('../../src/core/bridge/lifecycle-commands.ts');
const posting = await import('../../src/core/ledger/posting.ts');
const { A1_UPGRADE_SQL } = await import('../../src/core/db/a1-upgrade.ts');

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (p: string): string => readFileSync(resolvePath(repo, p), 'utf8');
const NOW = '2026-09-05T10:00:00.000Z';

interface Db {
  run(sql: string, p?: unknown[]): unknown;
  exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>;
  export(): Uint8Array;
}
const one = (db: Db, sql: string, p: unknown[] = []): unknown => db.exec(sql, p)[0]?.values?.[0]?.[0];

function realMigrations(): string[] {
  const dbSrc = src('src/core/db/database.ts');
  const start = dbSrc.indexOf('const migrations: string[] = [');
  const end = dbSrc.indexOf('\n  ];', start);
  const block = dbSrc.slice(start, end);
  return [...block.matchAll(/`([^`]*)`/g)].map((m) => m[1]);
}
const MIGRATIONS = realMigrations();

function freshDb(): Db {
  const db = new SQL.Database() as unknown as Db;
  db.run(src('src/core/db/schema.sql'));
  for (const stmt of MIGRATIONS) { try { db.run(stmt); } catch { /* schon da */ } }
  for (const stmt of A1_UPGRADE_SQL) { try { db.run(stmt); } catch { /* schon da */ } }
  db.run(COMMAND_LEDGER_DDL);
  db.run(COMMAND_LEDGER_INDEX);
  db.run("INSERT INTO branches (id, tenant_id, name, created_at, updated_at) VALUES ('branch-main','tenant-1','Haupt',?,?)", [NOW, NOW]);
  setTestDatabase(db as never);
  return db;
}

const ID = (n: string): string => `${n.padStart(8, '0')}-0000-4000-8000-000000000000`;
const identity = (n: string, op: string, hash = 'h1') => ({
  commandId: ID(n), tenantId: 'tenant-1', branchId: 'branch-main', userId: 'user-test', role: 'ADMIN', op, payloadHash: hash,
});

function deps(db: Db, opts: { failSave?: boolean } = {}) {
  const state = { saves: 0, failSave: opts.failSave === true, disk: null as Uint8Array | null };
  return {
    state,
    deps: {
      db: db as never,
      begin: posting.beginLedgerTransaction,
      commit: posting.commitLedgerTransaction,
      rollback: posting.rollbackLedgerTransaction,
      durableSave: async () => {
        if (state.failSave) throw new Error('disk full');
        state.disk = db.export();
        state.saves += 1;
      },
      now: () => NOW,
    },
  };
}


const { customerFullName } = await import('../../src/core/customers/customer-name.ts');

// ── 1) Der Anzeigename: kein „undefined", kein Leerzeichen am Ende, kein Doppel ──
{
  ok(customerFullName({ firstName: 'Ahmed', lastName: 'Al-Khalifa' }) === 'Ahmed Al-Khalifa', 'NAME beide Teile');
  ok(customerFullName({ firstName: 'Ahmed', lastName: '' }) === 'Ahmed', 'NAME ohne Nachnamen kein Leerzeichen am Ende');
  ok(customerFullName({ firstName: 'Ahmed', lastName: undefined }) === 'Ahmed', 'NAME undefined wird nie angezeigt');
  ok(customerFullName({ firstName: 'Ahmed', lastName: null }) === 'Ahmed', 'NAME null wird nie angezeigt');
  ok(customerFullName({ firstName: ' Ahmed ', lastName: '  ' }) === 'Ahmed', 'NAME Leerraum wird getrimmt');
  ok(customerFullName({ firstName: '', lastName: 'Hassan' }) === 'Hassan', 'NAME nur Nachname bleibt ohne Leerzeichen');
  ok(customerFullName(null) === '' && customerFullName(undefined) === '', 'NAME kein Kunde = leer');
}

// ── 2) PC2-Weg (customers.create über die Bridge): ohne Nachnamen anlegen ──
{
  resetDurabilityStateForTest();
  resetTransactionHealthForTest();
  const db = freshDb();
  installWriteGuard(db as never);
  const { deps: d } = deps(db);

  let threw = '';
  try { parseCustomerCreate({ firstName: 'Ahmed', phone: '+973 1' }); } catch (e) { threw = String(e); }
  ok(threw === '', `PARSE ohne Nachnamen kein Fehler (${threw})`);
  try { parseCustomerCreate({ firstName: 'Ahmed', lastName: '' }); threw = ''; } catch (e) { threw = String(e); }
  ok(threw === '', `PARSE leerer Nachname kein Fehler (${threw})`);

  const created = await runCustomerCreate(d, identity('11', 'customers.create'), { firstName: 'Ahmed', phone: '+973 1' });
  ok(created.kind === 'ok', `CREATE ohne Nachnamen entsteht (${JSON.stringify(created)})`);
  const value = (created as { value: { customerId: string; name: string } }).value;
  ok(value.name === 'Ahmed', `CREATE Name ohne Leerzeichen am Ende (${JSON.stringify(value.name)})`);
  ok(one(db, 'SELECT last_name FROM customers WHERE id = ?', [value.customerId]) === '',
    'CREATE last_name ist \'\' (NOT NULL bleibt erfüllt, keine Migration)');

  // Nachname nachträglich leeren (Kunden-Edit, PC2) — nie NULL.
  const cleared = await runCustomerUpdate(d, identity('12', 'customers.update', 'h12'),
    { id: value.customerId, lastName: '' });
  ok(cleared.kind === 'ok', `UPDATE Nachname leeren geht durch (${JSON.stringify(cleared)})`);
  const nulled = await runCustomerUpdate(d, identity('13', 'customers.update', 'h13'),
    { id: value.customerId, lastName: null });
  ok(nulled.kind === 'ok', `UPDATE lastName=null scheitert nicht am NOT NULL (${JSON.stringify(nulled)})`);
  ok(one(db, 'SELECT last_name FROM customers WHERE id = ?', [value.customerId]) === '',
    'UPDATE null wird als \'\' gespeichert');

  // Der Store liest den Kunden sauber zurück.
  const customerStore = await import('../../src/stores/customerStore.ts');
  customerStore.useCustomerStore.getState().loadCustomers();
  const c = customerStore.useCustomerStore.getState().customers.find((x: { id: string }) => x.id === value.customerId);
  ok(c && c.lastName === '' && customerFullName(c) === 'Ahmed', `STORE Anzeige „Ahmed" (${JSON.stringify(c && customerFullName(c))})`);

  // Ganz ohne Namen bleibt die Bridge-Regel: abgelehnt.
  try { parseCustomerCreate({ phone: '+973 2' }); threw = ''; } catch (e) { threw = String(e); }
  ok(threw.includes('First name is required'), 'PARSE ganz ohne Namen weiter abgelehnt');
}

// ── 3) Primary-Weg (Store direkt) ──────────────────────────────────────────
{
  const db = freshDb();
  const customerStore = await import('../../src/stores/customerStore.ts');
  const c = customerStore.useCustomerStore.getState().createCustomer({ firstName: 'Sara' } as never);
  ok(c.lastName === '' && one(db, 'SELECT last_name FROM customers WHERE id = ?', [c.id]) === '',
    'PRIMARY createCustomer ohne Nachnamen speichert \'\'');
}

// ── 4) Pins: die Formulare verlangen den Nachnamen nicht mehr, der Vorname bleibt Pflicht ──
{
  const list = src('src/pages/customers/CustomerList.tsx');
  ok(!/required label="LAST NAME/.test(list), 'PIN New Client: LAST NAME nicht mehr required');
  ok(/<Input required label="FIRST NAME"/.test(list), 'PIN New Client: FIRST NAME bleibt required');
  ok(/if \(!form\.firstName\?\.trim\(\)\) return;/.test(list) && !/!form\.lastName\) return/.test(list),
    'PIN New Client: Anlegen prüft nur den Vornamen');
  const detail = src('src/pages/customers/CustomerDetail.tsx');
  ok(!/errs\.lastName = 'Required'/.test(detail) && !/required label="LAST NAME/.test(detail),
    'PIN Kunden-Edit: Nachname nicht mehr Pflicht');
  ok(/customerUpdateNameIssue\(customer, \{ firstName: form\.firstName/.test(detail), 'PIN Kunden-Edit: Vorname bleibt Pflicht (gemeinsame Regel)');
}

// ── 5) EINE Namensregel: New Client, Edit, Schnellanlage, PC2 create/update ──
{
  const { customerCreateNameIssue, customerUpdateNameIssue, CUSTOMER_FIRST_NAME_REQUIRED, CUSTOMER_NAME_REQUIRED } =
    await import('../../src/core/customers/customer-name.ts');
  // Regel selbst
  ok(customerCreateNameIssue({ firstName: 'Ahmed' }) === null, 'REGEL Anlegen mit Vorname ok');
  ok(customerCreateNameIssue({ firstName: '  ' }) === CUSTOMER_FIRST_NAME_REQUIRED, 'REGEL Anlegen ohne Vorname abgelehnt');
  ok(customerCreateNameIssue({}) === CUSTOMER_FIRST_NAME_REQUIRED, 'REGEL Anlegen nur mit Nachname abgelehnt');
  ok(customerUpdateNameIssue({ firstName: 'Ahmed', lastName: 'A' }, { lastName: '' }) === null, 'REGEL Ändern: Nachname leeren ok');
  ok(customerUpdateNameIssue({ firstName: 'Ahmed', lastName: 'A' }, { firstName: '' }) === CUSTOMER_FIRST_NAME_REQUIRED, 'REGEL Ändern: vorhandenen Vornamen leeren abgelehnt');
  ok(customerUpdateNameIssue({ firstName: '', lastName: 'Hassan' }, { firstName: '', lastName: 'Hassan', phone: '1' } as never) === null, 'REGEL Altkunde ohne Vornamen bleibt speicherbar');
  ok(customerUpdateNameIssue({ firstName: '', lastName: 'Hassan' }, { phone: '1' } as never) === null, 'REGEL Altkunde: anderes Feld ändern ok');
  ok(customerUpdateNameIssue({ firstName: '', lastName: 'Hassan' }, { lastName: '' }) === CUSTOMER_NAME_REQUIRED, 'REGEL Altkunde: letzten Namen leeren abgelehnt');
  ok(customerUpdateNameIssue({ firstName: '', lastName: 'Hassan' }, { firstName: 'Ali' }) === null, 'REGEL Altkunde: Vornamen nachtragen ok');

  // PC2: Anlegen nur mit Nachname → abgelehnt; Altkunde ohne Vornamen über customers.update
  let threw = '';
  try { parseCustomerCreate({ lastName: 'Hassan' }); } catch (e) { threw = String(e); }
  ok(threw.includes('First name is required'), `PC2 create nur Nachname abgelehnt (${threw})`);
  resetDurabilityStateForTest();
  resetTransactionHealthForTest();
  const db = freshDb();
  installWriteGuard(db as never);
  const { deps: d } = deps(db);
  db.run("INSERT INTO customers (id, branch_id, first_name, last_name, created_at, updated_at) VALUES ('alt-1', 'branch-main', '', 'Hassan', '2026-01-01', '2026-01-01')");
  const vorher = one(db, "SELECT first_name || '|' || last_name FROM customers WHERE id = 'alt-1'", []);
  const tel = await runCustomerUpdate(d, identity('21', 'customers.update', 'h21'), { id: 'alt-1', phone: '+973 9' });
  ok(tel.kind === 'ok', `PC2 Altkunde ohne Vornamen: Telefon ändern geht (${JSON.stringify(tel)})`);
  ok(one(db, "SELECT first_name || '|' || last_name FROM customers WHERE id = 'alt-1'", []) === vorher, 'PC2 Altkunde: Name bleibt unverändert');
  const leeren = await runCustomerUpdate(d, identity('22', 'customers.update', 'h22'), { id: 'alt-1', lastName: '' });
  ok(leeren.kind !== 'ok', `PC2 Altkunde: letzten Namen leeren abgelehnt (${JSON.stringify(leeren).slice(0, 160)})`);
  const created = await runCustomerCreate(d, identity('23', 'customers.create'), { firstName: 'Mona' });
  const cid = (created as { value: { customerId: string } }).value.customerId;
  const vorn = await runCustomerUpdate(d, identity('24', 'customers.update', 'h24'), { id: cid, firstName: '' });
  ok(vorn.kind !== 'ok' && one(db, 'SELECT first_name FROM customers WHERE id = ?', [cid]) === 'Mona',
    `PC2 vorhandenen Vornamen leeren abgelehnt, Name bleibt (${JSON.stringify(vorn).slice(0, 160)})`);

  // Pins: Schnellanlage und NBR
  const quick = src('src/components/customers/QuickCustomerModal.tsx');
  ok(/customerCreateNameIssue\(\{ firstName \}\)/.test(quick) && /<Input required label="FIRST NAME"/.test(quick),
    'PIN Schnellanlage: gemeinsame Regel, Vorname Pflicht');
  const nbr = src('src/core/tax/nbr-export.ts');
  ok(/const base = `\$\{c\.firstName \?\? ''\} \$\{c\.lastName \?\? ''\}`\.trim\(\);/.test(nbr) && !/customerFullName/.test(nbr),
    'PIN NBR-Export: alte Namensformel unverändert (gemeldete Quartale byte-gleich)');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — customer optional last name: ${PASS} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('   - ' + f); process.exit(1); }
console.log('CUSTOMER_OPTIONAL_LAST_NAME_PROVED');
