// ════════════════════════════════════════════════════════════════════════════
// AI-OPT Phase 2 — EINE Kodierung für KI-Embeddings in `products.image_embedding`.
//
// Neu geschrieben wird ein BLOB: 4 Byte Kopf `E16` + Version 1, danach je Dimension ein IEEE-754-Halbwert
// (Float16, little-endian). 1536 Dimensionen = 3.076 Byte statt ≈ 29.400 Byte JSON-Text.
// Gelesen werden BEIDE Formate: das neue BLOB und der bisherige JSON-Text (Bestand vor der Umstellung).
// Alles andere (leer, kaputt, falscher Kopf, ungerade Länge, nicht-endliche Werte) gilt als FEHLEND — nie als Vektor.
// Dieselben Funktionen nutzen App, Umstellungswerkzeug und Tests; es gibt keinen zweiten Kodierweg.
// ════════════════════════════════════════════════════════════════════════════

export const F16_MAGIC = [0x45, 0x31, 0x36, 0x01] as const; // 'E','1','6', Version 1
const HEADER = F16_MAGIC.length;

/** Ganzzahlig runden, bei exakt ,5 zur geraden Zahl (x ist hier stets exakt darstellbar). */
function rundeGerade(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  return d > 0.5 || (d === 0.5 && f % 2 === 1) ? f + 1 : f;
}

/**
 * Double → Float16-Bits, IEEE „nearest even" DIREKT aus dem Double (keine Zwischenrundung über Float32).
 * Skalieren mit Zweierpotenzen ist im Double exakt, daher ist die eine Rundung exakt die der eingebauten Routine.
 */
export function toHalf(value: number): number {
  if (Number.isNaN(value)) return 0x7e00;
  const sign = value < 0 || Object.is(value, -0) ? 0x8000 : 0;
  const a = Math.abs(value);
  if (a === Infinity) return sign | 0x7c00;
  if (a === 0) return sign;
  if (a < 2 ** -14) return sign | rundeGerade(a * 2 ** 24);          // subnormal (1024 = kleinste Normale, passt in die Bits)
  let e = Math.floor(Math.log2(a));
  if (2 ** e > a) e--; else if (2 ** (e + 1) <= a) e++;             // log2 gegen Rundungsfehler absichern
  let m = rundeGerade(a * 2 ** (10 - e));                            // 1024…2048
  if (m === 2048) { m = 1024; e++; }
  if (e > 15) return sign | 0x7c00;                                  // > 65504 → Unendlich (beim Kodieren abgewiesen)
  return sign | ((e + 15) << 10) | (m - 1024);
}

/** Float16-Bits → float. */
export function fromHalf(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return mant ? NaN : sign * Infinity;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

/** Vektor → BLOB. Wirft bei leerem Vektor oder Werten, die Float16 nicht trägt (|x| > 65504, nicht endlich). */
export function encodeEmbedding(vec: ArrayLike<number>): Uint8Array {
  if (!vec || vec.length === 0) throw new Error('EMBEDDING_EMPTY');
  const out = new Uint8Array(HEADER + vec.length * 2);
  out.set(F16_MAGIC, 0);
  const dv = new DataView(out.buffer);
  // Die eingebaute Rundung (direkt aus dem Double, IEEE „nearest even") wo vorhanden — Node 24 / aktuelles Chromium;
  // sonst die eigene (über Float32; weicht in seltenen Gleichstandsfällen um eine Halb-Einheit ab, ≈ 1e-7 in der Ähnlichkeit).
  const nativ = typeof (dv as unknown as { setFloat16?: unknown }).setFloat16 === 'function';
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v) || Math.abs(v) > 65504) throw new Error('EMBEDDING_VALUE_OUT_OF_RANGE');
    if (nativ) (dv as unknown as { setFloat16: (o: number, v: number, le: boolean) => void }).setFloat16(HEADER + i * 2, v, true);
    else dv.setUint16(HEADER + i * 2, toHalf(v), true);
  }
  return out;
}

function asBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array((raw as ArrayBufferView).buffer, (raw as ArrayBufferView).byteOffset, (raw as ArrayBufferView).byteLength);
  return null;
}

/** Ist das ein Float16-BLOB dieses Formats (Kopf + gerade Nutzlänge)? */
export function isF16Blob(raw: unknown): boolean {
  const b = asBytes(raw);
  return !!b && b.length > HEADER && (b.length - HEADER) % 2 === 0 && F16_MAGIC.every((m, i) => b[i] === m);
}

/** Gespeicherter Wert → Vektor (BLOB oder JSON-Text); null = fehlend/ungültig/beschädigt. */
export function decodeEmbedding(raw: unknown): number[] | null {
  if (raw === null || raw === undefined) return null;
  const b = asBytes(raw);
  if (b) {
    if (!isF16Blob(b)) return null;
    const n = (b.length - HEADER) / 2;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const v = new Array<number>(n);
    // Eingebaut (Node 24 / aktuelles Chromium) ≈ 18× schneller als die eigene Umrechnung; Ergebnis identisch.
    const g = (dv as unknown as { getFloat16?: (o: number, le: boolean) => number }).getFloat16;
    for (let i = 0; i < n; i++) {
      const x = g ? g.call(dv, HEADER + i * 2, true) : fromHalf(dv.getUint16(HEADER + i * 2, true));
      if (!Number.isFinite(x)) return null;
      v[i] = x;
    }
    return v;
  }
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw[0] !== '[') return null;
    try {
      const a = JSON.parse(raw);
      if (!Array.isArray(a) || a.length === 0) return null;
      for (const x of a) if (typeof x !== 'number' || !Number.isFinite(x)) return null;
      return a as number[];
    } catch { return null; }
  }
  if (Array.isArray(raw)) return raw.length > 0 && raw.every((x) => typeof x === 'number' && Number.isFinite(x)) ? raw as number[] : null;
  return null;
}

/** Gespeicherter Wert gültig (lesbar, nicht leer)? */
export function embeddingStoredValid(raw: unknown): boolean {
  return decodeEmbedding(raw) !== null;
}

/** Welches Format liegt vor — für Messungen und das Umstellungswerkzeug. */
export function embeddingFormat(raw: unknown): 'f16' | 'json' | 'missing' | 'invalid' {
  if (raw === null || raw === undefined || raw === '') return 'missing';
  if (isF16Blob(raw)) return decodeEmbedding(raw) ? 'f16' : 'invalid';
  if (typeof raw === 'string') return decodeEmbedding(raw) ? 'json' : (raw === '[]' ? 'missing' : 'invalid');
  return 'invalid';
}
