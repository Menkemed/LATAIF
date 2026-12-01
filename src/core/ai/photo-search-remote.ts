// v0.8.119 — Search by Photo an PC2: dieselbe Suche, ausgeführt am Primary (`products.by_photo.get`).
// start → Fortschritt abfragen (status) → Ergebnis; Abbruch schickt `cancel` an den Primary (dort AbortSignal bis
// in die KI-Anfrage). PC2 schickt nur das Foto und bekommt nur IDs, Ähnlichkeit und „verkauft" — und zählt keine
// KI-Kosten (die zählt der Primary, der die KI fragt).
import { remoteRead, RemoteReadError, ERR_UNAVAILABLE, ERR_UNAUTHENTICATED } from '../bridge/remote-read.ts';
import { PhotoSearchAborted, PHOTO_SEARCH_MAX_RESULTS, type PhotoSearchHit, type PhotoSearchResult, type PhotoSearchStage } from './photo-search.ts';

export const OP_PRODUCTS_BY_PHOTO_GET = 'products.by_photo.get';
export type RemoteStage = 'sending' | 'queued';
type Read = (op: string, input: Record<string, unknown>) => Promise<unknown>;

export interface RemotePhotoSearchDeps {
  signal?: AbortSignal;
  onStage?: (s: PhotoSearchStage | RemoteStage) => void;
  read?: Read;
  pollMs?: number;
  maxWaitMs?: number;
  newId?: () => string;
}

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
});

/** Nur die erwartete Form annehmen — nie mehr als 20 Treffer, nur ID/Ähnlichkeit/verkauft. */
function ergebnisVon(v: Record<string, unknown>): PhotoSearchResult {
  const roh = Array.isArray(v.hits) ? v.hits : [];
  const hits: PhotoSearchHit[] = roh.slice(0, PHOTO_SEARCH_MAX_RESULTS)
    .filter((h): h is Record<string, unknown> => !!h && typeof h === 'object' && typeof (h as Record<string, unknown>).id === 'string' && Number.isFinite((h as Record<string, unknown>).score))
    .map((h) => ({ id: String(h.id), score: Number(h.score), sold: h.sold === true }));
  return { hits, compared: Number(v.compared) || 0, withoutEmbedding: Number(v.withoutEmbedding) || 0 };
}

export async function runRemotePhotoSearch(dataUrl: string, deps: RemotePhotoSearchDeps = {}): Promise<PhotoSearchResult> {
  const read: Read = deps.read ?? ((op, input) => remoteRead(op, input));
  const searchId = (deps.newId ?? (() => globalThis.crypto.randomUUID()))();
  const signal = deps.signal;
  const pollMs = deps.pollMs ?? 700;
  const bis = Date.now() + (deps.maxWaitMs ?? 3 * 60 * 1000);
  const abbrechen = () => { void read(OP_PRODUCTS_BY_PHOTO_GET, { action: 'cancel', searchId }).catch(() => undefined); };
  if (signal?.aborted) throw new PhotoSearchAborted();
  deps.onStage?.('sending');
  await read(OP_PRODUCTS_BY_PHOTO_GET, { action: 'start', searchId, image: dataUrl });
  if (signal?.aborted) { abbrechen(); throw new PhotoSearchAborted(); }
  deps.onStage?.('queued');
  for (;;) {
    await wait(pollMs, signal);
    if (signal?.aborted) { abbrechen(); throw new PhotoSearchAborted(); }
    if (Date.now() > bis) { abbrechen(); throw new RemoteReadError('PHOTO_SEARCH_TIMEOUT', 'the main computer did not finish the search in time'); }
    const v = (await read(OP_PRODUCTS_BY_PHOTO_GET, { action: 'status', searchId })) as Record<string, unknown>;
    if (signal?.aborted) { abbrechen(); throw new PhotoSearchAborted(); }
    if (v?.done === true) return ergebnisVon(v);
    const st = String(v?.stage ?? '');
    if (st === 'queued' || st === 'describing' || st === 'embedding' || st === 'comparing') deps.onStage?.(st);
  }
}

/** Der Satz für den Menschen — lokal wie über den Primary. */
export function remotePhotoSearchMessage(e: unknown): string {
  const code = e instanceof RemoteReadError ? e.code : '';
  const m = e instanceof Error ? e.message : String(e);
  if (code === 'PHOTO_SEARCH_BUSY' || m === 'PHOTO_SEARCH_BUSY') return 'Another photo search is running on the main computer — please try again in a moment.';
  if (code === 'PHOTO_SEARCH_AI_NOT_CONFIGURED') return 'AI is not set up on the main computer (Settings → AI).';
  if (/No API key/i.test(m)) return 'AI is not set up on this computer (Settings → AI).';
  if (code === 'PHOTO_SEARCH_IMAGE_TOO_LARGE') return 'The photo is too large — please choose a smaller one.';
  if (code === 'PHOTO_SEARCH_UNSUPPORTED_IMAGE' || /UNSUPPORTED_IMAGE/.test(m)) return 'Please choose a JPEG, PNG or WebP photo.';
  if (code === ERR_UNAVAILABLE) return 'The main computer is not reachable — nothing was saved. Please try again.';
  if (code === ERR_UNAUTHENTICATED) return 'Your session has expired — please sign in again.';
  if (code === 'PHOTO_SEARCH_TIMEOUT') return 'The search took too long and was stopped — please try again.';
  return `Search failed — nothing was saved. (${(code || m).slice(0, 120)})`;
}
