// ════════════════════════════════════════════════════════════════════════════
// AI-OPT 1c — Fotobeschreibung + Embedding je FOTOINHALT wiederverwenden.
//
// Schlüssel (`products.image_hash`, bisher ungenutzt und überall NULL):
//   ai1|<Beschreibungsmodell>|<Embedding-Modell>|<Prompt-Version>|<SHA-256 der Fotobytes>
// Dasselbe Foto (gleiche Bytes — z. B. das gemeinsame Foto von Modellvarianten) mit demselben Modell und
// demselben Auftrag ergibt dasselbe Ergebnis; ein anderes Modell oder ein geänderter Auftrag ergibt einen
// anderen Schlüssel, alte Ergebnisse werden dann NIE übernommen. Wird das Hauptfoto eines Artikels
// geändert, setzt der Bildweg Schlüssel, Beschreibung und Embedding gemeinsam auf NULL — ein veraltetes
// Ergebnis kann also nicht unter einem gültigen Schlüssel stehen.
//
// Gleichzeitige Anfragen für denselben Schlüssel (zwei Varianten, ein Foto) teilen sich EINEN KI-Lauf.
// Fehler und Wiederholung bleiben beim Aufrufer wie bisher: scheitert der Lauf, gibt es kein Ergebnis und
// keinen Eintrag; der nächste Versuch fragt erneut.
// ════════════════════════════════════════════════════════════════════════════
import { computeImageEmbedding, PHOTO_DESCRIBE_MODEL, PHOTO_EMBED_MODEL, PHOTO_PROMPT_VERSION, recordAiUsage } from './ai-service';
import { query } from '@/core/db/helpers';
import { decodeEmbedding, encodeEmbedding } from './embedding-codec';

export const PHOTO_AI_PREFIX = 'ai1';

export interface PhotoAi {
  description: string;
  embedding: number[];
  /** Der Wiederverwendungs-Schlüssel — gehört mit in `products.image_hash`. */
  aiKey: string;
  /** true = aus einem anderen Artikel mit demselben Foto übernommen, kein KI-Aufruf. */
  reused: boolean;
}

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Der Schlüssel eines Fotos (Data-URL) — aus den Bytes, dem Modell und dem Auftrag. */
export async function photoAiKey(dataUrl: string): Promise<string> {
  const komma = dataUrl.indexOf(',');
  const payload = komma >= 0 ? dataUrl.slice(komma + 1) : dataUrl;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [PHOTO_AI_PREFIX, PHOTO_DESCRIBE_MODEL, PHOTO_EMBED_MODEL, PHOTO_PROMPT_VERSION, hex(digest)].join('|');
}

/** Ein schon gespeichertes Ergebnis desselben Schlüssels (anderer Artikel), sonst null. */
export function reusablePhotoAi(aiKey: string, excludeProductId?: string): { description: string; embedding: number[] } | null {
  if (!aiKey.startsWith(PHOTO_AI_PREFIX + '|')) return null;
  const rows = query(
    `SELECT image_description AS d, image_embedding AS e FROM products
      WHERE image_hash = ? AND image_embedding IS NOT NULL AND image_embedding != '' AND image_description IS NOT NULL
        AND id != ? LIMIT 1`,
    [aiKey, excludeProductId ?? ''],
  );
  if (rows.length === 0) return null;
  // Beide Speicherformate (Float16-BLOB, JSON-Text); beschädigt → nicht wiederverwenden.
  const embedding = decodeEmbedding(rows[0].e);
  return embedding ? { description: String(rows[0].d), embedding } : null;
}

const laufend = new Map<string, Promise<{ description: string; embedding: number[] }>>();

/**
 * Beschreibung + Embedding für dieses Foto: wiederverwendet, wenn ein anderer Artikel genau dieses Foto mit
 * demselben Modell/Auftrag schon hat; sonst EIN KI-Lauf (gleichzeitige Anfragen desselben Fotos teilen ihn).
 */
export async function embedPhoto(dataUrl: string, opts: { productId?: string } = {}): Promise<PhotoAi> {
  const aiKey = await photoAiKey(dataUrl);
  const vorhanden = reusablePhotoAi(aiKey, opts.productId);
  if (vorhanden) {
    recordAiUsage('photo_description', PHOTO_DESCRIBE_MODEL, null, true);
    recordAiUsage('photo_embedding', PHOTO_EMBED_MODEL, null, true);
    return { ...vorhanden, aiKey, reused: true };
  }
  const schon = laufend.get(aiKey);
  if (schon) {
    const r = await schon;
    recordAiUsage('photo_description', PHOTO_DESCRIBE_MODEL, null, true);
    recordAiUsage('photo_embedding', PHOTO_EMBED_MODEL, null, true);
    return { ...r, aiKey, reused: true };
  }
  const lauf = computeImageEmbedding(dataUrl);
  laufend.set(aiKey, lauf);
  try {
    const r = await lauf;
    return { ...r, aiKey, reused: false };
  } finally {
    laufend.delete(aiKey);
  }
}

/** Die Spalten, die ein Foto-Ergebnis am Artikel setzt (Schlüssel, Beschreibung, Vektor) — EINE Stelle für alle Wege. */
export function photoAiUpdate(r: PhotoAi): { sql: string; params: unknown[] } {
  return {
    sql: 'image_hash = ?, image_description = ?, image_embedding = ?',
    params: [r.aiKey, r.description, encodeEmbedding(r.embedding)],
  };
}
