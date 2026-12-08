// ════════════════════════════════════════════════════════════════════════════
// ALTFOTO-UMSTELLUNG — Cutover eines Platzes, der schon unter einer früheren Größenklasse fertig war.
// Run: node test/media04a3b2a/cutover-historic-profile.test.ts
// Echter Orchestrator + Koordinator + Resolver auf sql.js, Gateway gestellt (wie cutover.test.ts).
// ════════════════════════════════════════════════════════════════════════════

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import initSqlJs from 'sql.js';
import { applyMediaSchema, MEDIA_ENTITY_SCOPE } from '../../src/core/db/media-schema.ts';
import { MediaDbCoordinator } from '../../src/core/media/coordinator.ts';
import {
  StockMediaOrchestrator,
  type OrchestratorLease,
  type OrchestratorRawDb,
} from '../../src/core/media/orchestrator.ts';
import { ProductMediaResolver } from '../../src/core/media/product-media-resolver.ts';
import {
  ProductMediaCutoverService,
  decodeDataUrl,
  canonicalRequestHash,
  cutoverRequestId,
  appendRequestId,
  CUTOVER_PROTO_VERSION,
  CUTOVER_NORM_PARAMS,
} from '../../src/core/media/product-media-cutover.ts';
import type { FinalizeResult } from '../../src/core/media/coordinator.ts';
import type { IngestAndFinalizeInput } from '../../src/core/media/orchestrator.ts';
import type {
  AbortInput, AbortResult, CommitInput, CommitResult, MediaBytes,
  MediaCommandGateway, PrepareInput, PrepareResult, ReadVerifiedInput, RecoveryOutcome,
} from '../../src/core/media/gateway.ts';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const WASM = join(repo, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');

let PASS = 0, FAIL = 0;
const failures: string[] = [];
function ok(cond: unknown, msg: string): void {
  if (cond) PASS++;
  else { FAIL++; failures.push(msg); console.log(`  ✗ ${msg}`); }
}
async function throws(msg: string, expected: string, fn: () => Promise<unknown>): Promise<void> {
  try { await fn(); ok(false, `${msg} — expected ${expected}, got none`); }
  catch (e) {
    const code = (e as { code?: string; message?: string }).code ?? (e as Error).message;
    ok(code === expected, `${msg} — expected ${expected}, got ${code}`);
  }
}

// ── deterministic image payloads ────────────────────────────────────────────
// A legacy data: URL whose decoded bytes are stable per (product,index). The
// fake gateway derives its rendition hashes from those bytes, so the whole
// pipeline is content-addressed exactly like production.

function legacyDataUrl(seed: string): string {
  // 24 deterministic bytes → base64 data URL.
  const bytes = new Uint8Array(24);
  for (let i = 0; i < 24; i++) bytes[i] = (seed.charCodeAt(i % seed.length) + i) & 0xff;
  const b64 = Buffer.from(bytes).toString('base64');
  return `data:image/jpeg;base64,${b64}`;
}
function bytesOfDataUrl(src: string): Uint8Array {
  return decodeDataUrl(src).bytes;
}
function sha256Hex(b: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(b)).digest('hex');
}

// The fake gateway keys renditions by the INPUT byte hash so identical bytes
// dedupe and distinct bytes diverge — same content-addressing the real core has.
class FakeGateway implements MediaCommandGateway {
  private byHash = new Map<string, { main: string; thumb: string; mainBytes: Uint8Array; thumbBytes: Uint8Array }>();
  private files = new Map<string, { bytes: Uint8Array; mime: string; ext: string }>();
  private reqBytes = new Map<string, Uint8Array>();
  commitShouldThrowFor: string | null = null; // ingestRequestId to fail commit on
  readonly commits: string[] = [];

  private renditionsFor(scope: string, inputBytes: Uint8Array) {
    const h = sha256Hex(inputBytes);
    let r = this.byHash.get(h);
    if (!r) {
      const mainH = sha256Hex(concat(inputBytes, new Uint8Array([1])));
      const thumbH = sha256Hex(concat(inputBytes, new Uint8Array([2])));
      const mainBytes = concat(inputBytes, new Uint8Array([0xaa]));
      const thumbBytes = concat(inputBytes, new Uint8Array([0xbb]));
      r = { main: mainH, thumb: thumbH, mainBytes, thumbBytes };
      this.byHash.set(h, r);
    }
    this.files.set(`${scope}::${r.main}`, { bytes: r.mainBytes, mime: 'image/jpeg', ext: 'jpg' });
    this.files.set(`${scope}::${r.thumb}`, { bytes: r.thumbBytes, mime: 'image/jpeg', ext: 'jpg' });
    return r;
  }

  async prepareStockImage(i: PrepareInput): Promise<PrepareResult> {
    this.reqBytes.set(`${i.tenantScope}::${i.ingestRequestId}`, i.imageBytes);
    const r = this.renditionsFor(i.tenantScope, i.imageBytes);
    return {
      ingest_request_id: i.ingestRequestId, request_hash: i.requestHash, state: 'prepared',
      main_descriptor: desc(r.main, r.mainBytes.length, 800, 600),
      thumbnail_descriptor: desc(r.thumb, r.thumbBytes.length, 200, 150),
    };
  }
  async commitStockImage(i: CommitInput): Promise<CommitResult> {
    this.commits.push(i.ingestRequestId);
    if (this.commitShouldThrowFor === i.ingestRequestId) throw new Error('MEDIA_INGEST_NOT_FOUND');
    const bytes = this.reqBytes.get(`${i.tenantScope}::${i.ingestRequestId}`);
    if (!bytes) throw new Error('MEDIA_INGEST_NOT_FOUND');
    const r = this.renditionsFor(i.tenantScope, bytes);
    return {
      state: 'published',
      main_descriptor: desc(r.main, r.mainBytes.length, 800, 600),
      thumbnail_descriptor: desc(r.thumb, r.thumbBytes.length, 200, 150),
      main_storage_key: `${i.tenantScope}/${r.main.slice(0, 2)}/${r.main}.jpg`,
      thumbnail_storage_key: `${i.tenantScope}/${r.thumb.slice(0, 2)}/${r.thumb}.jpg`,
    };
  }
  async abortStockImage(i: AbortInput): Promise<AbortResult> { return { ingest_request_id: i.ingestRequestId, state: 'aborted' }; }
  async readVerifiedMedia(i: ReadVerifiedInput): Promise<MediaBytes> {
    const f = this.files.get(`${i.tenantScope}::${i.hash}`);
    if (!f) throw new Error('MEDIA_FILE_MISSING');
    return { bytes: f.bytes, hash: i.hash, byte_size: f.bytes.length, mime_type: f.mime, extension: f.ext };
  }
  async recoverMediaIngests(): Promise<RecoveryOutcome[]> { return []; }
}
function desc(hash: string, size: number, w: number, h: number) {
  return { hash, extension: 'jpg', content_kind: 'raster_image', mime_type: 'image/jpeg', byte_size: size, width: w, height: h };
}
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length); out.set(a, 0); out.set(b, a.length); return out;
}

// ── the "disk" + lease ──────────────────────────────────────────────────────
class Disk { image: Uint8Array | null = null; writes = 0; failOnWrite: number | null = null; }
function leaseFor(db: OrchestratorRawDb, disk: Disk): OrchestratorLease {
  return {
    db, epoch: 0,
    async saveDurably() {
      disk.writes++;
      if (disk.failOnWrite !== null && disk.writes === disk.failOnWrite) throw new Error('DISK_FULL');
      disk.image = (db as unknown as { export(): Uint8Array }).export();
    },
    release() {},
  };
}

// ── fixture DB ──────────────────────────────────────────────────────────────
function seedEntityStubs(db: any): void {
  db.run(`CREATE TABLE tenants  (id TEXT PRIMARY KEY)`);
  db.run(`CREATE TABLE branches (id TEXT PRIMARY KEY, tenant_id TEXT)`);
  db.run(`CREATE TABLE users    (id TEXT PRIMARY KEY, tenant_id TEXT)`);
  for (const t of Object.values(MEDIA_ENTITY_SCOPE)) {
    db.run(`CREATE TABLE IF NOT EXISTS ${t.table} (id TEXT PRIMARY KEY, branch_id TEXT, tenant_id TEXT${t.idCol === 'id' ? '' : `, ${t.idCol} TEXT`})`);
  }
  db.run(`ALTER TABLE products ADD COLUMN images TEXT DEFAULT '[]'`);
  db.run(`INSERT INTO tenants  (id) VALUES ('t1'),('t2')`);
  db.run(`INSERT INTO branches (id, tenant_id) VALUES ('b1','t1'),('b2','t1'),('bx','t2')`);
  db.run(`INSERT INTO products (id, branch_id, images) VALUES
            ('p1','b1','[]'),('p2','b1','[]'),('q1','b2','[]'),('px','bx','[]')`);
}

// A test hash that is deterministic but cheap (no SubtleCrypto): binds bytes.
async function testHash(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes);
}

// Build a cutover service + orchestrator wired to one db + disk.
function wire(db: any, gw: FakeGateway, disk: Disk, opts: { tenantId?: string; branchId?: string } = {}) {
  const orch = new StockMediaOrchestrator({ gateway: gw, leaseFactory: () => leaseFor(db, disk) });
  const cleared: string[] = [];
  const clearState = { fail: false };
  const svc = new ProductMediaCutoverService({
    dbProvider: () => db,
    orchestrator: orch,
    tenantId: opts.tenantId ?? 't1',
    branchId: opts.branchId ?? 'b1',
    computeRequestHash: (b) => testHash(b),
    commitLegacyCleared: async (productId) => {
      if (clearState.fail) throw new Error('CLEAR_SAVE_FAILED');
      db.run(`UPDATE products SET images='[]' WHERE id=?`, [productId]);
      disk.writes++;
      disk.image = db.export();
      cleared.push(productId);
    },
  });
  return { orch, svc, cleared, clearState };
}

function legacyOf(db: any, productId: string): string {
  const r = db.exec(`SELECT images FROM products WHERE id=?`, [productId]);
  return r.length ? String(r[0].values[0][0]) : '';
}
function gallery(db: any, productId: string): Array<[number, number]> {
  const r = db.exec(`SELECT sort_order, is_primary FROM media_links WHERE entity_id=? AND deleted_at IS NULL ORDER BY sort_order`, [productId]);
  return r.length ? (r[0].values as any[]).map((v) => [Number(v[0]), Number(v[1])] as [number, number]) : [];
}
function linkRows(db: any, productId: string): number {
  const r = db.exec(`SELECT COUNT(*) FROM media_links WHERE entity_id=?`, [productId]);
  return r.length ? Number(r[0].values[0][0]) : 0;
}
function reopen(SQL: any, disk: Disk) {
  if (!disk.image) throw new Error('nothing persisted');
  return new SQL.Database(disk.image);
}
async function resolveKind(db: any, gw: FakeGateway, productId: string, tenantId = 't1', branchId = 'b1') {
  return new ProductMediaResolver({ dbProvider: () => db, gateway: gw, tenantId, branchId }).resolveProductMedia(productId);
}
function ingestJobIds(db: any, productId: string): string[] {
  const r = db.exec(`SELECT ingest_request_id FROM media_ingest_jobs WHERE requested_entity_id=? ORDER BY ingest_request_id`, [productId]);
  return r.length ? (r[0].values as any[]).map((v) => String(v[0])) : [];
}

// ══════════════════════════════════════════════════════════════════════════
// ALTFOTO-UMSTELLUNG — ein Platz, der schon einmal unter einer FRÜHEREN Größenklasse fertig
// umgestellt wurde (vor v0.8.111 immer `standard`), und dessen Foto danach wieder eingebettet wurde.
// ══════════════════════════════════════════════════════════════════════════

/** Spiegel des echten Vertrags: der Anfrage-Hash bindet Größenklasse UND die SHA-256 der Bytes. */
async function profHash(bytes: Uint8Array, _scope: string, profile = 'standard'): Promise<string> {
  return sha256Hex(new TextEncoder().encode(`${profile}|${sha256Hex(bytes)}`));
}

function wireMode(db: any, gw: FakeGateway, disk: Disk, mode: 'alt' | 'neu', verify = true) {
  const orch = new StockMediaOrchestrator({ gateway: gw, leaseFactory: () => leaseFor(db, disk) });
  const clearState = { fail: false };
  const svc = new ProductMediaCutoverService({
    dbProvider: () => db,
    orchestrator: orch,
    tenantId: 't1',
    branchId: 'b1',
    // „alt" = vor v0.8.111: immer `standard`, egal welche Klasse der Artikel hat.
    computeRequestHash: (b, s, p) => profHash(b, s, mode === 'alt' ? 'standard' : (p ?? 'standard')),
    verifyStoredMedia: verify
      ? async (ref) => { await gw.readVerifiedMedia({ tenantScope: 't1', hash: ref.hash, extension: ref.extension }); }
      : undefined,
    commitLegacyCleared: async (productId) => {
      if (clearState.fail) throw new Error('CLEAR_SAVE_FAILED');
      db.run(`UPDATE products SET images='[]' WHERE id=?`, [productId]);
      disk.writes++;
      disk.image = db.export();
    },
  });
  return { svc, clearState };
}
const count = (db: any, sql: string, p: unknown[] = []): number => Number(db.exec(sql, p)[0]?.values?.[0]?.[0] ?? 0);
const jobs = (db: any) => count(db, 'SELECT COUNT(*) FROM media_ingest_jobs');
const allLinks = (db: any) => count(db, 'SELECT COUNT(*) FROM media_links');
const objects = (db: any) => count(db, 'SELECT COUNT(*) FROM media_objects');
const linkIds = (db: any, pid: string): string[] =>
  (db.exec(`SELECT link_id FROM media_links WHERE entity_id=? AND deleted_at IS NULL ORDER BY sort_order`, [pid])[0]?.values ?? []).map((v: any) => String(v[0]));

/** Alte Version stellt um, danach schreibt ein Echo die Altbilder wieder ein. */
async function historisch(SQL: any, urls: string[]) {
  const db = new SQL.Database(); seedEntityStubs(db); applyMediaSchema(db);
  const gw = new FakeGateway(); const disk = new Disk();
  db.run(`UPDATE products SET images=? WHERE id='p1'`, [JSON.stringify(urls)]);
  const alt = wireMode(db, gw, disk, 'alt');
  const r = await alt.svc.ensureProductMediaCutover('p1');
  ok(r.action === 'migrated' && legacyOf(db, 'p1') === '[]', 'Vorlauf: alte Version hat umgestellt und geleert');
  db.run(`UPDATE products SET images=? WHERE id='p1'`, [JSON.stringify(urls)]); // das Echo
  disk.image = db.export();
  return { db, gw, disk };
}

async function main(): Promise<void> {
  const SQL = await initSqlJs({ locateFile: () => WASM });

  // §1 Ein Foto, früher `standard`, heute andere Klasse → umgestellt OHNE neuen Import
  {
    const urls = [legacyDataUrl('h1')];
    const { db, gw, disk } = await historisch(SQL, urls);
    const vor = { j: jobs(db), l: allLinks(db), o: objects(db), c: gw.commits.length, ids: linkIds(db, 'p1') };
    const neu = wireMode(db, gw, disk, 'neu');
    const r = await neu.svc.ensureProductMediaCutover('p1');
    ok(r.action === 'resumed_and_cleared' && r.imported === 1, `§1 umgestellt (${r.action}/${r.imported})`);
    ok(legacyOf(db, 'p1') === '[]', '§1 eingebettete Kopie entfernt');
    ok(jobs(db) === vor.j && allLinks(db) === vor.l && objects(db) === vor.o, '§1 kein neuer Job, keine neue Verknüpfung, kein neues Objekt');
    ok(gw.commits.length === vor.c, '§1 kein erneuter Import (kein Commit an den Bildspeicher)');
    ok(linkIds(db, 'p1').join() === vor.ids.join(), '§1 dieselbe Verknüpfung wie vorher');
    const rv = await resolveKind(db, gw, 'p1');
    ok(rv.kind === 'media' && rv.items.length === 1, `§1 Anzeige aus der Galerie (${rv.kind})`);
    const db2 = reopen(SQL, disk);
    ok(legacyOf(db2, 'p1') === '[]' && gallery(db2, 'p1').length === 1, '§1 nach Neustart dauerhaft: leer + 1 Verknüpfung');
  }

  // §2 Drei Fotos, Reihenfolge und Hauptbild bleiben
  {
    const urls = [0, 1, 2].map((i) => legacyDataUrl(`h2-${i}`));
    const { db, gw, disk } = await historisch(SQL, urls);
    const ids = linkIds(db, 'p1'); const c = gw.commits.length;
    const r = await wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1');
    ok(r.imported === 3 && legacyOf(db, 'p1') === '[]', '§2 drei Plätze umgestellt');
    ok(linkIds(db, 'p1').join() === ids.join() && gallery(db, 'p1').map((g) => g.join(':')).join() === '0:1,1:0,2:0', '§2 Reihenfolge + Hauptbild unverändert');
    ok(gw.commits.length === c, '§2 kein erneuter Import');
  }

  // §3 Wiederholung → No-op, keine Duplikate
  {
    const { db, gw, disk } = await historisch(SQL, [legacyDataUrl('h3')]);
    const neu = wireMode(db, gw, disk, 'neu');
    await neu.svc.ensureProductMediaCutover('p1');
    const vor = { j: jobs(db), l: allLinks(db), o: objects(db) };
    const r2 = await neu.svc.ensureProductMediaCutover('p1');
    const r3 = await neu.svc.ensureProductMediaCutover('p1');
    ok(r2.action === 'noop_already_migrated' && r3.action === 'noop_already_migrated', '§3 zweiter/dritter Lauf: nichts zu tun');
    ok(jobs(db) === vor.j && allLinks(db) === vor.l && objects(db) === vor.o, '§3 keine Duplikate');
  }

  // §4 Ohne geprüften Dateizugang keine Übernahme (bisheriges Verhalten)
  {
    const urls = [legacyDataUrl('h4')];
    const { db, gw, disk } = await historisch(SQL, urls);
    await throws('§4 ohne Prüfzugang bleibt der Konflikt', 'MEDIA_CUTOVER_INGEST_FAILED',
      () => wireMode(db, gw, disk, 'neu', false).svc.ensureProductMediaCutover('p1'));
    ok(legacyOf(db, 'p1') === JSON.stringify(urls), '§4 eingebettetes Foto unberührt');
  }

  // §5 Echter Konflikt: andere Bytes am selben Platz → gesperrt, nichts entfernt
  {
    const { db, gw, disk } = await historisch(SQL, [legacyDataUrl('h5')]);
    const anders = [legacyDataUrl('h5-NEU')];
    db.run(`UPDATE products SET images=? WHERE id='p1'`, [JSON.stringify(anders)]);
    const l = allLinks(db); const c = gw.commits.length;
    await throws('§5 andere Bytes → Konflikt bleibt', 'MEDIA_CUTOVER_INGEST_FAILED',
      () => wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1'));
    ok(legacyOf(db, 'p1') === JSON.stringify(anders), '§5 das (neue) eingebettete Foto bleibt');
    ok(allLinks(db) === l && gw.commits.length === c, '§5 keine Verknüpfung, kein Import');
  }

  // §6 Galeriedatei fehlt / beschädigt → nichts entfernt
  {
    const urls = [legacyDataUrl('h6')];
    const { db, gw, disk } = await historisch(SQL, urls);
    const main = String(db.exec(`SELECT result_json FROM media_ingest_jobs`)[0].values[0][0]);
    const mainHash = JSON.parse(main).value.main.hash as string;
    (gw as any).files.delete(`t1::${mainHash}`);
    await throws('§6 fehlende Hauptdatei', 'MEDIA_CUTOVER_INGEST_FAILED',
      () => wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1'));
    ok(legacyOf(db, 'p1') === JSON.stringify(urls), '§6 eingebettetes Foto bleibt, wenn die Galeriedatei fehlt');
  }

  // §7 Verknüpfung inzwischen stillgelegt → Manifest stimmt nicht → nichts entfernt
  {
    const urls = [legacyDataUrl('h7')];
    const { db, gw, disk } = await historisch(SQL, urls);
    db.run(`UPDATE media_links SET deleted_at='2026-12-01T00:00:00Z' WHERE entity_id='p1'`);
    await throws('§7 stillgelegte Verknüpfung', 'MEDIA_CUTOVER_MANIFEST_MISMATCH',
      () => wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1'));
    ok(legacyOf(db, 'p1') === JSON.stringify(urls) && gallery(db, 'p1').length === 0, '§7 eingebettetes Foto bleibt, keine neue Verknüpfung');
  }

  // §8 Beschädigtes Job-Ergebnis → keine Übernahme
  {
    const urls = [legacyDataUrl('h8')];
    const { db, gw, disk } = await historisch(SQL, urls);
    db.run(`UPDATE media_ingest_jobs SET result_json='{kaputt'`);
    await throws('§8 beschädigtes Ergebnis', 'MEDIA_CUTOVER_INGEST_FAILED',
      () => wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1'));
    ok(legacyOf(db, 'p1') === JSON.stringify(urls), '§8 eingebettetes Foto bleibt');
  }

  // §9 Abbruch beim Leeren → nichts verloren; Neustart + Wiederholung ohne Duplikat
  {
    const urls = [legacyDataUrl('h9')];
    const { db, gw, disk } = await historisch(SQL, urls);
    const neu = wireMode(db, gw, disk, 'neu');
    neu.clearState.fail = true;
    await throws('§9 Leeren scheitert', 'CLEAR_SAVE_FAILED', () => neu.svc.ensureProductMediaCutover('p1'));
    const db2 = reopen(SQL, disk);
    ok(legacyOf(db2, 'p1') === JSON.stringify(urls) && gallery(db2, 'p1').length === 1, '§9 nach Neustart: Foto eingebettet + Galerie, nichts verloren');
    const l = allLinks(db2);
    const r = await wireMode(db2, gw, disk, 'neu').svc.ensureProductMediaCutover('p1');
    ok(r.action === 'resumed_and_cleared' && legacyOf(db2, 'p1') === '[]' && allLinks(db2) === l, '§9 Wiederholung schließt ab, ohne Duplikat');
  }

  // §10 Neues Foto am Ende bleibt erhalten: früher [A], heute [A, B] → A übernommen, B neu importiert
  {
    const a = legacyDataUrl('h10-A'), b = legacyDataUrl('h10-B');
    const { db, gw, disk } = await historisch(SQL, [a]);
    db.run(`UPDATE products SET images=? WHERE id='p1'`, [JSON.stringify([a, b])]);
    const c = gw.commits.length;
    const r = await wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1');
    ok(r.imported === 2 && legacyOf(db, 'p1') === '[]', '§10 beide Plätze in der Galerie');
    ok(gw.commits.length === c + 1, '§10 nur das NEUE Foto wurde importiert');
    ok(gallery(db, 'p1').map((g) => g.join(':')).join() === '0:1,1:0', '§10 Reihenfolge A, B');
  }

  // §12 Galeriebild später neu verdichtet (neue Generation derselben Ablage, alte Datei entfernt — Bildspeicher-Wartung)
  {
    const urls = [legacyDataUrl('h12')];
    const { db, gw, disk } = await historisch(SQL, urls);
    const res = JSON.parse(String(db.exec(`SELECT result_json FROM media_ingest_jobs`)[0].values[0][0])).value;
    const neuBytes = new Uint8Array([9, 8, 7, 6, 5]); const neuHash = sha256Hex(neuBytes);
    db.run(`INSERT INTO media_blob_generations SELECT tenant_id, blob_id, 2, 't1/xx/${neuHash}.jpg', '${neuHash}', ${neuBytes.length}, content_kind, mime_type, extension,
              width, height, page_count, duration_ms, is_encrypted, dek_version, gen_status${'' /* restliche Spalten */}
              ${db.exec(`PRAGMA table_info(media_blob_generations)`)[0].values.slice(16).map((v: any) => ', ' + String(v[1])).join('')}
            FROM media_blob_generations WHERE blob_id = ? AND generation_no = 1`, [res.mainBlobId]);
    db.run(`UPDATE media_blobs SET current_generation_no = 2 WHERE blob_id = ?`, [res.mainBlobId]);
    (gw as any).files.set(`t1::${neuHash}`, { bytes: neuBytes, mime: 'image/jpeg', ext: 'jpg' });
    (gw as any).files.delete(`t1::${res.main.hash}`);
    const c = gw.commits.length;
    const r = await wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1');
    ok(r.action === 'resumed_and_cleared' && legacyOf(db, 'p1') === '[]', '§12 neu verdichtetes Galeriebild: umgestellt über die aktuelle Generation');
    ok(gw.commits.length === c && gallery(db, 'p1').length === 1, '§12 kein Import, eine Verknüpfung');
    // … aber fehlt auch die AKTUELLE Datei, bleibt alles stehen
    const b = await historisch(SQL, [legacyDataUrl('h12b')]);
    const rb = JSON.parse(String(b.db.exec(`SELECT result_json FROM media_ingest_jobs`)[0].values[0][0])).value;
    (b.gw as any).files.delete(`t1::${rb.thumbnail.hash}`);
    await throws('§12 fehlende Vorschaudatei', 'MEDIA_CUTOVER_INGEST_FAILED', () => wireMode(b.db, b.gw, b.disk, 'neu').svc.ensureProductMediaCutover('p1'));
    ok(legacyOf(b.db, 'p1') !== '[]', '§12 ohne prüfbare Vorschaudatei bleibt das eingebettete Foto');
  }

  // §11 Normaler Weg unverändert: ein Artikel ohne früheren Job wird wie bisher importiert
  {
    const db = new SQL.Database(); seedEntityStubs(db); applyMediaSchema(db);
    const gw = new FakeGateway(); const disk = new Disk();
    db.run(`UPDATE products SET images=? WHERE id='p1'`, [JSON.stringify([legacyDataUrl('h11')])]);
    const r = await wireMode(db, gw, disk, 'neu').svc.ensureProductMediaCutover('p1');
    ok(r.action === 'migrated' && gw.commits.length === 1 && legacyOf(db, 'p1') === '[]', '§11 Erstumstellung wie bisher');
  }

  console.log(`\nALTFOTO-UMSTELLUNG historische Größenklasse: ${PASS} passed, ${FAIL} failed`);
  if (FAIL > 0) { for (const f of failures) console.log('  - ' + f); process.exit(1); }
  console.log('LEGACY_CUTOVER_HISTORIC_PROFILE_PROVED');
}

main().catch((e) => { console.error(e); process.exit(1); });
