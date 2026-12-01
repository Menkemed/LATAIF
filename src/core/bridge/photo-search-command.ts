// ════════════════════════════════════════════════════════════════════════════
// v0.8.119 — Search by Photo von PC2: der Fernweg `products.by_photo.get` (Auskunft, keine Buchung).
//
// Die KI und der Vergleich laufen AUSSCHLIESSLICH am Primary (dieselbe `runPhotoSearch` wie lokal, mit seinem
// Schlüssel; Kosten im Zählwerk des Primary — PC2 zählt nichts). PC2 schickt nur das Foto und bekommt nur
// Artikel-ID, Ähnlichkeit und „verkauft" zurück — nie einen Vektor, nie eine Beschreibung, nie den Schlüssel.
//
// Drei Aktionen, ein Name (die Zulassungsliste wächst um genau einen Eintrag):
//   start  { searchId, image }  → nimmt die Suche an und antwortet SOFORT (die KI läuft im Hintergrund — eine
//                                  Auskunft hält den gemeinsamen Leseabschnitt sonst Sekunden lang und
//                                  bremst jede Buchung). Belegt: PHOTO_SEARCH_BUSY.
//   status { searchId }         → Fortschritt, am Ende das Ergebnis (danach ist der Auftrag vergessen).
//   cancel { searchId }         → bricht ab (AbortSignal bis in die KI-Anfrage).
// Nur der Absender (Benutzer + Filiale aus dem geprüften Token) sieht und bricht seine Suche ab. Das Foto liegt
// nur im Speicher, bis die Beschreibung fertig ist; nichts wird gespeichert. Aufträge verfallen (TTL).
// ════════════════════════════════════════════════════════════════════════════
import { registerCommand, BusinessError } from './command-registry';
import { businessWriteScheduler } from './command-scheduler';
import { getDatabase } from '@/core/db/database';
import { decodeEmbedding } from '@/core/ai/embedding-codec';
import { runPhotoSearch, PhotoSearchAborted, PHOTO_SEARCH_GATE, type PhotoSearchItem, type PhotoSearchResult, type PhotoSearchStage } from '@/core/ai/photo-search';

export const OP_PRODUCTS_BY_PHOTO_GET = 'products.by_photo.get';
/** Größte angenommene Data-URL (PC2 verkleinert auf ≤ 1.600 px; ≈ 0,3–1 MB). */
export const PHOTO_SEARCH_REMOTE_MAX_IMAGE_CHARS = 8 * 1024 * 1024;
/** Ein fertiger, nicht abgeholter Auftrag verfällt nach dieser Zeit; ein laufender spätestens nach `MAX_RUN_MS`. */
export const PHOTO_SEARCH_JOB_TTL_MS = 2 * 60 * 1000;
const MAX_RUN_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FIELDS: Record<string, readonly string[]> = { start: ['action', 'searchId', 'image'], status: ['action', 'searchId'], cancel: ['action', 'searchId'] };

interface Job {
  owner: string; branch: string; started: number; finished?: number;
  stage: PhotoSearchStage | 'queued'; ac: AbortController;
  result?: PhotoSearchResult; error?: string;
}
const jobs = new Map<string, Job>();

interface Envelope { actor?: { userId?: string; branchId?: string; tenantId?: string }; input?: Record<string, unknown> }

function aufraeumen(now: number): void {
  for (const [id, j] of jobs) {
    if ((j.finished && now - j.finished > PHOTO_SEARCH_JOB_TTL_MS) || now - j.started > MAX_RUN_MS) { j.ac.abort(); jobs.delete(id); }
  }
}

/** Die Artikel der Filiale mit ihren VORHANDENEN Embeddings — kurz im gemeinsamen Leseabschnitt gelesen. */
async function itemsOf(branch: string): Promise<PhotoSearchItem[]> {
  return businessWriteScheduler.runShared(async () => {
    const r = getDatabase().exec('SELECT id, image_embedding, stock_status FROM products WHERE branch_id = ?', [branch]);
    return (r[0]?.values ?? []).map((v) => ({ id: String(v[0]), embedding: decodeEmbedding(v[1]), stockStatus: v[2] == null ? null : String(v[2]) }));
  });
}

function fehlerCode(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/No API key/i.test(m)) return 'PHOTO_SEARCH_AI_NOT_CONFIGURED';
  if (/UNSUPPORTED_IMAGE/.test(m)) return 'PHOTO_SEARCH_UNSUPPORTED_IMAGE';
  return 'PHOTO_SEARCH_FAILED';   // nie die rohe Meldung der KI zurückgeben
}

/** Für Tests: alle Aufträge vergessen (laufende abbrechen). */
export function resetPhotoSearchJobsForTest(): void { for (const j of jobs.values()) j.ac.abort(); jobs.clear(); }

export async function photoSearchCommand(p: unknown, deps: { run?: typeof runPhotoSearch; now?: () => number } = {}): Promise<Record<string, unknown>> {
  const env = (p ?? {}) as Envelope;
  const branch = env.actor?.branchId, user = env.actor?.userId;
  if (typeof branch !== 'string' || !branch) throw new BusinessError('BRANCH_REQUIRED', 'no branch in the authenticated request');
  if (typeof user !== 'string' || !user) throw new BusinessError('USER_REQUIRED', 'no user in the authenticated request');
  const inp = env.input && typeof env.input === 'object' ? env.input : {};
  const action = String(inp.action ?? '');
  const erlaubt = FIELDS[action];
  if (!erlaubt) throw new BusinessError('UNKNOWN_ACTION', 'action must be start, status or cancel');
  for (const k of Object.keys(inp)) if (!erlaubt.includes(k)) throw new BusinessError('UNKNOWN_FIELD', `this read does not take "${k}"`);
  const searchId = String(inp.searchId ?? '');
  if (!UUID.test(searchId)) throw new BusinessError('INVALID_SEARCH_ID', 'searchId must be a UUID');
  const now = (deps.now ?? Date.now)();
  aufraeumen(now);
  const owner = `${user}|${branch}`;
  const job = jobs.get(searchId);
  if (action !== 'start') {
    if (!job || job.owner !== owner) throw new BusinessError('PHOTO_SEARCH_NOT_FOUND', 'no such photo search (finished, expired or not yours)');
    if (action === 'cancel') { job.ac.abort(); jobs.delete(searchId); return { cancelled: true }; }
    if (job.finished) {
      jobs.delete(searchId);   // einmal abgeholt = vergessen
      if (job.error) throw new BusinessError(job.error, job.error === 'PHOTO_SEARCH_AI_NOT_CONFIGURED' ? 'AI is not set up on the main computer' : 'the photo search failed — nothing was saved');
      return { done: true, stage: 'comparing', ...job.result };
    }
    return { done: false, stage: job.stage };
  }
  // start
  if (job) throw new BusinessError('PHOTO_SEARCH_DUPLICATE_ID', 'this searchId is already in use');
  const image = inp.image;
  if (typeof image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) throw new BusinessError('PHOTO_SEARCH_UNSUPPORTED_IMAGE', 'send a JPEG, PNG or WebP photo');
  if (image.length > PHOTO_SEARCH_REMOTE_MAX_IMAGE_CHARS) throw new BusinessError('PHOTO_SEARCH_IMAGE_TOO_LARGE', 'the photo is too large');
  const frei = PHOTO_SEARCH_GATE.tryStart();
  if (!frei) throw new BusinessError('PHOTO_SEARCH_BUSY', 'another photo search is running on the main computer');
  const j: Job = { owner, branch, started: now, stage: 'queued', ac: new AbortController() };
  jobs.set(searchId, j);
  const run = deps.run ?? runPhotoSearch;
  void (async () => {
    try {
      j.result = await run(image, { signal: j.ac.signal, onStage: (s) => { j.stage = s; }, items: () => itemsOf(branch) });
    } catch (e) {
      if (!(e instanceof PhotoSearchAborted)) j.error = fehlerCode(e);
    } finally {
      j.finished = (deps.now ?? Date.now)();
      frei();
    }
  })();
  return { accepted: true, stage: 'queued' };
}

registerCommand(OP_PRODUCTS_BY_PHOTO_GET, { kind: 'read', handler: (p) => photoSearchCommand(p) });
