// PERFORMANCE C3 — die KI-Vektoren der Artikel werden NICHT mehr mit der Artikelliste geladen (sie sind ~75 % der
// Artikeldaten und die Liste liest sie nie). Wer sie braucht — Fotosuche am Primary, Duplikat-Scan, Duplikat-Schutz
// beim Handy-Import, Nachberechnen — holt sie hier, frisch aus der Datenbank, dann wenn er sie braucht.
// Dieselbe Regel wie zuvor beim Laden der Liste: Filiale, ohne Bulk-Systemartikel, `decodeEmbedding` (Float16 oder
// Alt-JSON; fehlend, leer oder unlesbar = kein Vektor). Am PC2 (keine eigene Datenbank) wie bisher: keine Vektoren.
import { query, currentBranchId } from '../db/helpers';
import { decodeEmbedding } from './embedding-codec';
import { isClientMode } from '../bridge/client-mode';

export function loadProductEmbeddings(branchId?: string, onlyIds?: Iterable<string>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (isClientMode()) return out;
  const branch = branchId ?? currentBranchId();
  const want = onlyIds ? new Set(onlyIds) : null;
  if (want && want.size === 0) return out;
  const rows = query(
    "SELECT id, image_embedding FROM products WHERE branch_id = ? AND id NOT LIKE 'bulk-%' AND image_embedding IS NOT NULL AND image_embedding <> ''",
    [branch],
  );
  for (const r of rows) {
    const id = String(r.id);
    if (want && !want.has(id)) continue;
    const e = decodeEmbedding(r.image_embedding);
    if (e && e.length > 0) out.set(id, e);
  }
  return out;
}
