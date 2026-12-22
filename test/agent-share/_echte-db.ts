// Übernommen aus test/perf/_echte-db.ts (Stand 2cb9fca5) — nur Testhilfe, kein Produktcode aus Etappe S.
// Teil 10 (Etappe S) — die ECHTE `database.ts` in Node: Laden, Migrationen, Speichern und Umbenennen laufen wirklich über Dateien
// in einem eigenen Testordner. Gestellt sind nur die Tauri-Grenze (Datei-API, Pfade) und die Vite-Importe.
// `platte` ist der Eingriff: Schreiben verzögern/scheitern lassen, Schreibvorgänge zählen, vor dem Umbenennen dazwischengehen.
import { registerHooks } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ordner = mkdtempSync(join(tmpdir(), 'lataif-csd-save-'));
export const datei = join(ordner, 'lataif.db');
process.on('exit', () => { try { rmSync(ordner, { recursive: true, force: true }); } catch { /* Windows hält sie noch */ } });
interface Eingriff { ordner: string; datei: string; schreiben: number; vorSchreiben: ((pfad: string) => Promise<void> | void) | null; vorUmbenennen: ((ziel: string) => Promise<void> | void) | null }
export const platte: Eingriff = { ordner, datei, schreiben: 0, vorSchreiben: null, vorUmbenennen: null };
(globalThis as { __platte?: Eingriff }).__platte = platte;

const modul = (c: string) => ({ url: 'data:text/javascript,' + encodeURIComponent(c), shortCircuit: true });
const FS = `import * as f from 'node:fs/promises';import {existsSync} from 'node:fs';const p=globalThis.__platte;
export const writeFile=async(z,d)=>{p.schreiben++;await p.vorSchreiben?.(z);return f.writeFile(z,d)};
export const readFile=async z=>new Uint8Array(await f.readFile(z));
export const stat=async z=>{const s=await f.stat(z);return{size:s.size,mtime:s.mtime}};
export const rename=async(a,b)=>{await p.vorUmbenennen?.(b);return f.rename(a,b)};
export const remove=z=>f.rm(z);export const mkdir=(z,o)=>f.mkdir(z,o);export const exists=async z=>existsSync(z);`;
const datei_ = (p: string) => ({ url: pathToFileURL(resolve(repo, p)).href, shortCircuit: true });
registerHooks({
  resolve(s: string, c: { parentURL?: string }, next: (s: string, c: unknown) => unknown) {
    if (s.endsWith('.wasm?url')) return modul(`export default ${JSON.stringify(resolve(repo, 'node_modules/sql.js/dist/sql-wasm.wasm'))}`);
    if (s.endsWith('schema.sql?raw')) return modul(`export default ${JSON.stringify(readFileSync(resolve(repo, 'src/core/db/schema.sql'), 'utf8'))}`);
    if (s === '@tauri-apps/plugin-fs') return modul(FS);
    if (/runtime\/runtime-paths(\.ts)?$/.test(s)) return modul('export const getRuntimePaths=async()=>({dataRoot:globalThis.__platte.ordner,businessDb:globalThis.__platte.datei})');
    if (s === '@tauri-apps/api/core' || s === '@tauri-apps/api/event') return datei_('test/bridge/_tauri-shim.ts');
    if (s === '../auth/auth' && c.parentURL?.includes('/db/helpers')) return datei_('test/sync/_auth-shim.ts');
    const p = s.startsWith('@/') ? resolve(repo, 'src', s.slice(2)) : s.startsWith('.') && c.parentURL?.startsWith('file:') ? resolve(dirname(fileURLToPath(c.parentURL)), s) : null;
    if (p) for (const e of ['', '.ts', '.tsx', '/index.ts']) if (/\.\w+$/.test(p + e) && existsSync(p + e)) return { url: pathToFileURL(p + e).href, shortCircuit: true };
    return next(s, c);
  },
} as never);

const ls = new Map<string, string>([['lataif_session', JSON.stringify({ branchId: 'branch-main', userId: 'user-owner' })]]);
export const storage = { getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => { ls.set(k, String(v)); }, removeItem: (k: string) => { ls.delete(k); } };
Object.assign(globalThis, { localStorage: storage, window: { localStorage: storage, __TAURI_INTERNALS__: {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, confirm: () => true } });
console.warn = () => {}; console.info = () => {}; console.error = () => {};

export const lade = <T = Record<string, never>>(p: string) => import(pathToFileURL(resolve(repo, p)).href) as Promise<T>;
export const src = (p: string) => readFileSync(resolve(repo, p), 'utf8').replace(/\r\n/g, '\n');
let gut = 0, rot = 0;
export const ok = (c: unknown, m: string) => { if (c) gut++; else { rot++; console.log('  FAIL', m); } };
export function ende(name: string): never { console.log(`${name}: ${gut} bestanden, ${rot} fehlgeschlagen`); process.exit(rot === 0 ? 0 : 1); }
export const warte = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const wirft = async (f: () => unknown): Promise<string> => { try { await f(); return ''; } catch (e) { return String((e as Error).message) || 'Fehler'; } };

export interface Db { run(sql: string, p?: unknown[]): unknown; exec(sql: string, p?: unknown[]): Array<{ columns: string[]; values: unknown[][] }>; export(): Uint8Array; close(): void }
const initSqlJs = (await import('sql.js')).default;
export const SQL = await initSqlJs({ locateFile: (f: string) => resolve(repo, 'node_modules/sql.js/dist', f) }) as unknown as { Database: new (b?: Uint8Array) => Db; stackSave(): number; stackAlloc(n: number): number; stackRestore(n: number): void };
/** Was JETZT in der Datei steht — unabhängig von der geöffneten Datenbank. */
export function aufPlatte(sql: string): unknown[][] { const d = new SQL.Database(readFileSync(datei)); try { return d.exec(sql)[0]?.values ?? []; } finally { d.close(); } }

export const NOW = '2026-09-08T08:00:00.000Z';
export function zeile(db: Db, tabelle: string, werte: Record<string, unknown>): void {
  const w: Record<string, unknown> = { ...werte };
  for (const [, name, typ, notnull, dflt] of db.exec(`PRAGMA table_info(${tabelle})`)[0].values as Array<[number, string, string, number, unknown]>) {
    if (name in w || !notnull || dflt !== null) continue;
    w[name] = /_at$/.test(name) ? NOW : /INT|REAL|NUM/i.test(typ) ? 0 : /branch_id/.test(name) ? 'branch-main' : /tenant_id/.test(name) ? 'tenant-1' : '';
  }
  const k = Object.keys(w);
  db.run(`INSERT INTO ${tabelle} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, k.map((x) => w[x]));
}

/**
 * ECHTE Ablehnung: SQLite selbst verweigert das nächste COMMIT (aufgeschobene Fremdschlüssel-Prüfung) — kein nachgestellter Fehler.
 * Eingeschleust wird nur eine verwaiste Zeile direkt nach dem BEGIN. Rückgabe: wieder abschalten.
 */
export function commitWirdAbgelehnt(db: Db): () => void {
  db.run('CREATE TABLE IF NOT EXISTS test_par(id TEXT PRIMARY KEY)');
  db.run('CREATE TABLE IF NOT EXISTS test_kind(id TEXT, p TEXT REFERENCES test_par(id) DEFERRABLE INITIALLY DEFERRED)');
  const roh = db.run;
  db.run = (sql: string, p?: unknown[]) => {
    if (!/^\s*BEGIN/i.test(sql)) return roh.call(db, sql, p);
    roh.call(db, 'PRAGMA foreign_keys=ON');
    const r = roh.call(db, sql, p);
    roh.call(db, 'PRAGMA defer_foreign_keys=ON'); roh.call(db, "INSERT INTO test_kind VALUES('k','fehlt')");
    return r;
  };
  return () => { db.run = roh; db.run('PRAGMA foreign_keys=OFF'); };
}

// ── Abgleich-Server: nimmt einzeln bestätigt an (nach seinem COMMIT), liefert alles ab `since` ──
export interface Eintrag { id: number; change_id?: string; table_name: string; record_id: string; action: string; data: string; group_id?: string; group_seq?: number; group_size?: number; group_checksum?: string }
export const server = { log: [] as Eintrag[], online: true, pushes: 0, beiPush: null as ((neu: Eintrag[]) => void) | null };
export function serverStarten(): void {
  (globalThis as { fetch: unknown }).fetch = async (u: string, o?: { body?: string }) => {
    if (!server.online) throw new TypeError('fetch failed');
    const json = (b: unknown) => ({ ok: true, status: 200, json: async () => b });
    if (u.includes('/api/sync/push')) {
      const cs = (JSON.parse(String(o!.body)) as { changes: Eintrag[] }).changes; server.pushes++; server.beiPush?.(cs);
      return json({ results: cs.map((c) => {
        if (server.log.some((x) => x.change_id === c.change_id)) return { change_id: c.change_id, status: 'duplicate' };
        server.log.push({ ...c, id: server.log.length + 1 }); return { change_id: c.change_id, status: 'committed' };
      }) });
    }
    if (u.includes('/api/sync/pull')) {
      const since = Number(/since=(\d+)/.exec(u)![1]);
      return json({ server_fingerprint: 'a'.repeat(32), changes: server.log.filter((x) => x.id > since), last_sync_id: server.log.length, log_head: server.log.length });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}
