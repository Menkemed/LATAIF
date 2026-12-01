// ════════════════════════════════════════════════════════════════════════════
// v0.8.119 — Search by Photo (Collections), Option A (docs/ai-photo-search-proposal.md).
//
// Kundenfoto → gpt-4o-mini-Beschreibung (derselbe Auftrag wie bei den Artikelfotos) → text-embedding-3-small →
// Kosinus gegen die VORHANDENEN Embeddings der Artikel (Float16, beim Laden dekodiert) → bis zu 20 Treffer.
//   • Nichts wird gespeichert: weder das Kundenfoto noch Beschreibung noch Suchvektor (nur im Speicher der Suche).
//   • Kein Artikel-Embedding wird neu berechnet; Artikel ohne Embedding nehmen nicht teil (gezählt).
//   • Keine automatische KI-Nachprüfung: genau zwei Aufrufe je Suche, gezählt als photo_search_* im KI-Zählwerk.
//   • Reihenfolge: die 20 ähnlichsten Artikel; darin verfügbare zuerst, verkaufte danach (deutlich markiert).
//   • Abbruch (AbortSignal) jederzeit; höchstens EINE Suche gleichzeitig (PhotoSearchGate).
// ════════════════════════════════════════════════════════════════════════════
import { cosineSimilarity, describeProductImage, embedText } from './ai-service.ts';

export const PHOTO_SEARCH_MAX_RESULTS = 20;
export const PHOTO_SEARCH_FEATURE_DESCRIPTION = 'photo_search_description';
export const PHOTO_SEARCH_FEATURE_EMBEDDING = 'photo_search_embedding';
export const PHOTO_SEARCH_HINT = 'For best results, use a front-facing photo.';
/** Größte Kante des hochgeladenen Fotos (wie die normalisierten Artikelfotos; spart Upload, gleiche Qualität). */
export const PHOTO_SEARCH_MAX_EDGE = 1600;
export const PHOTO_SEARCH_MAX_FILE_BYTES = 25 * 1024 * 1024;

export interface PhotoSearchItem { id: string; embedding?: number[] | null; stockStatus?: string | null }
export interface PhotoSearchHit { id: string; score: number; sold: boolean }
export interface PhotoSearchResult { hits: PhotoSearchHit[]; compared: number; withoutEmbedding: number }

/** Verkauft = nicht mehr verfügbar (kanonisch SOLD; auch Verbrauch/Abschreibung). */
export function isSoldStatus(s: string | null | undefined): boolean {
  const v = String(s ?? '').toLowerCase();
  return v === 'sold' || v === 'consumed' || v === 'write_off';
}

/** Rang: die `max` ähnlichsten (Kosinus) — darin verfügbare vor verkauften, je Gruppe nach Ähnlichkeit. */
export function rankPhotoSearch(query: readonly number[], items: readonly PhotoSearchItem[], max = PHOTO_SEARCH_MAX_RESULTS): PhotoSearchResult {
  const scored: PhotoSearchHit[] = [];
  let ohne = 0;
  for (const it of items) {
    if (!it.embedding || it.embedding.length !== query.length) { ohne++; continue; }
    scored.push({ id: it.id, score: cosineSimilarity(query as number[], it.embedding), sold: isSoldStatus(it.stockStatus) });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const top = scored.slice(0, max);
  const hits = [...top.filter((h) => !h.sold), ...top.filter((h) => h.sold)];
  return { hits, compared: scored.length, withoutEmbedding: ohne };
}

/** Zielgröße beim Verkleinern (Seitenverhältnis bleibt; nie vergrößern). */
export function photoSearchTargetSize(w: number, h: number, maxEdge = PHOTO_SEARCH_MAX_EDGE): { width: number; height: number } {
  const m = Math.max(w, h);
  if (!(m > maxEdge)) return { width: w, height: h };
  const f = maxEdge / m;
  return { width: Math.round(w * f), height: Math.round(h * f) };
}

export type PhotoSearchStage = 'describing' | 'embedding' | 'comparing';
export interface PhotoSearchDeps {
  describe?: (dataUrl: string, signal?: AbortSignal) => Promise<string>;
  embed?: (text: string, signal?: AbortSignal) => Promise<number[]>;
  items: () => readonly PhotoSearchItem[] | Promise<readonly PhotoSearchItem[]>;
  signal?: AbortSignal;
  onStage?: (s: PhotoSearchStage) => void;
}
export class PhotoSearchAborted extends Error { constructor() { super('PHOTO_SEARCH_ABORTED'); } }

function pruefeAbbruch(signal?: AbortSignal): void { if (signal?.aborted) throw new PhotoSearchAborted(); }

/** Eine Suche. Wirft `PhotoSearchAborted` bei Abbruch, sonst den Fehler der KI (nie ein Teilergebnis). */
export async function runPhotoSearch(dataUrl: string, deps: PhotoSearchDeps): Promise<PhotoSearchResult> {
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(dataUrl)) throw new Error('PHOTO_SEARCH_UNSUPPORTED_IMAGE');
  const describe = deps.describe ?? ((u, signal) => describeProductImage(u, { feature: PHOTO_SEARCH_FEATURE_DESCRIPTION, signal }));
  const embed = deps.embed ?? ((t, signal) => embedText(t, { feature: PHOTO_SEARCH_FEATURE_EMBEDDING, signal }));
  pruefeAbbruch(deps.signal);
  deps.onStage?.('describing');
  let text: string;
  try { text = await describe(dataUrl, deps.signal); } catch (e) { pruefeAbbruch(deps.signal); throw e; }
  pruefeAbbruch(deps.signal);
  if (!text.trim()) throw new Error('PHOTO_SEARCH_EMPTY_DESCRIPTION');
  deps.onStage?.('embedding');
  let vec: number[];
  try { vec = await embed(text, deps.signal); } catch (e) { pruefeAbbruch(deps.signal); throw e; }
  pruefeAbbruch(deps.signal);
  deps.onStage?.('comparing');
  const items = await deps.items();
  pruefeAbbruch(deps.signal);
  return rankPhotoSearch(vec, items);
}

/** Höchstens eine Suche gleichzeitig: `tryStart` liefert ein Freigabe-Token oder null (läuft schon). */
export class PhotoSearchGate {
  private aktiv = false;
  get busy(): boolean { return this.aktiv; }
  tryStart(): (() => void) | null {
    if (this.aktiv) return null;
    this.aktiv = true;
    let frei = false;
    return () => { if (!frei) { frei = true; this.aktiv = false; } };
  }
}

/** Der EINE Wächter des Rechners: lokale Suche am Primary und Suchen von PC2 teilen ihn (eine Suche gleichzeitig). */
export const PHOTO_SEARCH_GATE = new PhotoSearchGate();
