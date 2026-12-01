// ════════════════════════════════════════════════════════════════════════════
// P3 (01.12.2026) — Duplikat-Scan (Einstellungen → Duplicates): Stufe 1 + Stufe 2 mit Paar-Cache.
//
// Stufe 1 (lokal, kostenlos) — unverändert gegenüber SettingsPage bis v0.8.118: Kosinus der gespeicherten
//   Embeddings ≥ 0,75, nur gleiche Kategorie; Stücke desselben Modells und Stücke mit verschiedenen
//   Seriennummern sind nie Kandidaten (Owner-Regel v0.8.113). Sortiert nach Kosinus absteigend.
// Stufe 2 (KI-Fotovergleich, kostenpflichtig) — je Kandidatenpaar höchstens EIN Aufruf, und nur, wenn es
//   für genau diese beiden Fotos mit genau diesem Modell + Auftrag noch kein gültiges Urteil gibt:
//   • Paar-Cache: Schlüssel = Version (Modell + Auftrag) + SHA-256 beider Fotos (Reihenfolge egal). Ein neues
//     Foto ergibt einen neuen Schlüssel; Kategorie, Modellgruppe und Seriennummer prüft Stufe 1 bei jedem Scan neu.
//     Ein anderes Modell oder ein geänderter Auftrag (`PAIRWISE_PROMPT_VERSION`) verwirft den ganzen Cache.
//   • Gespeichert wird NUR ein gültiges Urteil (`valid`). Fehler, nicht auswertbare Antworten und fehlende Fotos
//     nie — sie werden beim nächsten Scan erneut versucht.
//   • Innerhalb eines Scans teilen Paare mit denselben zwei Fotos einen Aufruf.
//   • Zwei byte-gleiche Fotos sind dasselbe Bild — Urteil „gleich" ohne Aufruf (die KI sähe zweimal dasselbe Bild).
//     Nur für ein Paar, das die Artikelregeln (`pairAllowed`) bestanden hat; nie im Cache.
//   • Der Cache speichert NUR das Bildurteil eines Fotopaares (Schlüssel aus Foto-Hashes) — keine Artikel-ID,
//     keine Aussage über physische Stücke. Die Artikelregeln werden vor jeder Verwendung neu geprüft.
//   • Begrenzt: höchstens `MAX_ENTRIES` Urteile; darüber fallen die am längsten ungenutzten weg.
// ════════════════════════════════════════════════════════════════════════════
import { cosineSimilarity, PAIRWISE_MODEL, PAIRWISE_PROMPT_VERSION, type PairwiseVisualMatchResult } from './ai-service.ts';

export const STAGE1_THRESHOLD = 0.75;
/** Version des Paar-Caches: wechselt mit Modell oder Auftrag des Fotovergleichs. */
export const PAIR_CACHE_VERSION = `dp1|${PAIRWISE_MODEL}|${PAIRWISE_PROMPT_VERSION}`;
export const PAIR_CACHE_STORAGE_KEY = 'lataif.duplicatePairCache';
/** ≈ 60–200 Byte je Urteil → höchstens ~2 MB im lokalen Speicher. */
export const MAX_ENTRIES = 12000;

export interface ScanItem {
  id: string;
  categoryId?: string;
  /** Modellgruppe (product_models) — Stücke desselben Modells sind nie Duplikate. */
  modelId?: string;
  serial?: string;
  embedding: number[];
}
export interface CandidatePair { a: string; b: string; cosine: number }

const normSerial = (s?: string) => String(s ?? '').trim().toUpperCase();
/**
 * Die Artikelregeln eines Paares (Owner-Regeln v0.8.113) — unabhängig von Foto, Vektor und Cache:
 * verschiedene Artikel, gleiche Kategorie, nicht dieselbe Modellgruppe (Varianten teilen oft ein Foto),
 * nicht zwei verschiedene Seriennummern. Gilt in Stufe 1 UND erneut in Stufe 2 vor jedem Urteil.
 */
export function pairAllowed(a: ScanItem, b: ScanItem): boolean {
  if (a.id === b.id) return false;
  if (a.categoryId !== b.categoryId) return false;
  if (a.modelId && a.modelId === b.modelId) return false;
  const sa = normSerial(a.serial), sb = normSerial(b.serial);
  if (sa && sb && sa !== sb) return false;
  return true;
}

/** Stufe 1 — exakt die bisherigen Regeln. */
export function stage1Candidates(items: readonly ScanItem[], threshold = STAGE1_THRESHOLD): CandidatePair[] {
  const out: CandidatePair[] = [];
  const ser = items.map((p) => normSerial(p.serial));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (a.categoryId !== b.categoryId) continue;
      if (a.modelId && a.modelId === b.modelId) continue;
      if (ser[i] && ser[j] && ser[i] !== ser[j]) continue;
      const cos = cosineSimilarity(a.embedding, b.embedding);
      if (cos >= threshold) out.push({ a: a.id, b: b.id, cosine: cos });
    }
  }
  out.sort((x, y) => y.cosine - x.cosine);
  return out;
}

// ── Paar-Cache ─────────────────────────────────────────────────────────────
export interface PairVerdict { isMatch: boolean; confidence: 'high' | 'medium' | 'low'; reason: string }
interface Entry { m: 0 | 1; c: 'h' | 'm' | 'l'; r?: string; u: number }
interface Stored { v: string; e: Record<string, Entry> }
export interface KeyValueStorage { getItem(k: string): string | null; setItem(k: string, v: string): void }

const C2: Record<PairVerdict['confidence'], Entry['c']> = { high: 'h', medium: 'm', low: 'l' };
const C1: Record<Entry['c'], PairVerdict['confidence']> = { h: 'high', m: 'medium', l: 'low' };

function hex(buf: ArrayBuffer): string { return Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, '0')).join(''); }
async function sha256(text: string): Promise<string> { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))); }
/** SHA-256 der Bildbytes einer Data-URL (wie photo-ai `photoAiKey`). */
export async function photoHash(dataUrl: string): Promise<string> {
  const k = dataUrl.indexOf(',');
  return sha256(k >= 0 ? dataUrl.slice(k + 1) : dataUrl);
}
/** Schlüssel eines Fotopaares (Reihenfolge egal), 24 Hex-Zeichen (96 Bit). */
export async function pairKey(hashA: string, hashB: string, version = PAIR_CACHE_VERSION): Promise<string> {
  const [x, y] = hashA < hashB ? [hashA, hashB] : [hashB, hashA];
  return (await sha256(`${version}|${x}|${y}`)).slice(0, 24);
}

export class DuplicatePairCache {
  private entries: Record<string, Entry> = {};
  private dirty = false;
  private storage: KeyValueStorage | null;
  private version: string;
  private max: number;
  private now: () => number;
  constructor(storage: KeyValueStorage | null, version = PAIR_CACHE_VERSION, max = MAX_ENTRIES, now: () => number = () => Date.now()) {
    this.storage = storage; this.version = version; this.max = max; this.now = now;
    try {
      const raw = storage?.getItem(PAIR_CACHE_STORAGE_KEY);
      const s = raw ? (JSON.parse(raw) as Stored) : null;
      // anderes Modell / anderer Auftrag / beschädigt → alles verwerfen
      if (s && s.v === this.version && s.e && typeof s.e === 'object') this.entries = s.e;
      else if (raw) this.dirty = true;
    } catch { this.entries = {}; this.dirty = true; }
  }
  get size(): number { return Object.keys(this.entries).length; }
  get(key: string): PairVerdict | null {
    const e = this.entries[key];
    if (!e || (e.m !== 0 && e.m !== 1) || !C1[e.c]) return null;
    e.u = this.now(); this.dirty = true;
    return { isMatch: e.m === 1, confidence: C1[e.c], reason: e.r ?? '' };
  }
  /** Nur gültige Urteile. Begründung nur bei „gleich" (wird angezeigt) — spart Platz. */
  set(key: string, v: PairVerdict): void {
    this.entries[key] = { m: v.isMatch ? 1 : 0, c: C2[v.confidence] ?? 'l', ...(v.isMatch ? { r: v.reason.slice(0, 120) } : {}), u: this.now() };
    this.dirty = true;
    const keys = Object.keys(this.entries);
    if (keys.length > this.max) {
      keys.sort((a, b) => this.entries[a].u - this.entries[b].u);
      for (const k of keys.slice(0, keys.length - this.max)) delete this.entries[k];
    }
  }
  /** Schreiben (einmal am Ende eines Scans). Scheitert der Speicher (voll), bleibt nur dieser Lauf ohne Cache. */
  save(): boolean {
    if (!this.dirty || !this.storage) return true;
    try { this.storage.setItem(PAIR_CACHE_STORAGE_KEY, JSON.stringify({ v: this.version, e: this.entries } satisfies Stored)); this.dirty = false; return true; } catch { return false; }
  }
}

// ── Stufe 2 ────────────────────────────────────────────────────────────────
export interface Stage2Deps {
  /** Die Artikel des Scans — jedes Paar wird vor Cache und Foto-Vergleich erneut gegen `pairAllowed` geprüft.
   *  Ein Paar, dessen Artikel hier fehlen, wird nie geprüft (fail-closed). */
  items: ReadonlyMap<string, ScanItem>;
  loadPhoto(id: string): Promise<string | null>;
  check(a: string, b: string): Promise<PairwiseVisualMatchResult>;
  cache: DuplicatePairCache;
  concurrency?: number;
  onProgress?(done: number, total: number): void;
}
export interface ConfirmedPair { a: string; b: string; cosine: number; reason: string; confidence: 'high' | 'medium' | 'low' }
export interface Stage2Stats { pairs: number; calls: number; cacheHits: number; sharedInScan: number; identicalPhoto: number; noPhoto: number; failed: number; refusedByRules: number }

export async function runStage2(pairs: readonly CandidatePair[], deps: Stage2Deps): Promise<{ confirmed: ConfirmedPair[]; stats: Stage2Stats }> {
  const stats: Stage2Stats = { pairs: pairs.length, calls: 0, cacheHits: 0, sharedInScan: 0, identicalPhoto: 0, noPhoto: 0, failed: 0, refusedByRules: 0 };
  const confirmed: ConfirmedPair[] = [];
  const fotos = new Map<string, Promise<{ url: string; hash: string } | null>>();
  const foto = (id: string) => {
    let f = fotos.get(id);
    if (!f) { f = deps.loadPhoto(id).then(async (url) => (url ? { url, hash: await photoHash(url) } : null)).catch(() => null); fotos.set(id, f); }
    return f;
  };
  const laufend = new Map<string, Promise<PairVerdict | null>>();
  let next = 0, done = 0;
  const worker = async () => {
    while (next < pairs.length) {
      const pair = pairs[next++];
      let verdict: PairVerdict | null = null;
      const ia = deps.items.get(pair.a), ib = deps.items.get(pair.b);
      // Artikelregeln ZUERST: weder ein gleiches Foto noch ein gespeichertes Bildurteil übergeht sie.
      if (!ia || !ib || !pairAllowed(ia, ib)) { stats.refusedByRules++; done++; deps.onProgress?.(done, pairs.length); continue; }
      const [fa, fb] = await Promise.all([foto(pair.a), foto(pair.b)]);
      if (!fa || !fb) stats.noPhoto++;
      else if (fa.hash === fb.hash) { stats.identicalPhoto++; verdict = { isMatch: true, confidence: 'high', reason: 'Identical photo' }; }
      else {
        const key = await pairKey(fa.hash, fb.hash);
        verdict = deps.cache.get(key);
        if (verdict) stats.cacheHits++;
        else if (laufend.has(key)) { stats.sharedInScan++; verdict = await laufend.get(key)!; }
        else {
          const p = (async () => {
            stats.calls++;
            try {
              const r = await deps.check(fa.url, fb.url);
              if (!r.valid) { stats.failed++; return null; }
              const v = { isMatch: r.isMatch, confidence: r.confidence, reason: r.reason };
              deps.cache.set(key, v);
              return v;
            } catch { stats.failed++; return null; }
          })();
          laufend.set(key, p);
          verdict = await p;
        }
      }
      if (verdict?.isMatch) confirmed.push({ a: pair.a, b: pair.b, cosine: pair.cosine, reason: verdict.reason || 'AI confirmed same product', confidence: verdict.confidence });
      done++;
      deps.onProgress?.(done, pairs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(deps.concurrency ?? 4, pairs.length) }, () => worker()));
  deps.cache.save();
  return { confirmed, stats };
}
