// v0.8.119 — Search by Photo (Collections). Kern: src/core/ai/photo-search.ts.
// Foto wählen → Vorschau → „Search" → Fortschritt (Abbrechen möglich) → bis zu 20 Treffer als Detailkarten
// (ProductHoverCard), verfügbare zuerst, verkaufte markiert. Foto, Beschreibung und Suchvektor bleiben nur im
// Speicher und verschwinden mit dem Dialog.
// Am Primary läuft die Suche hier im Fenster; an PC2 über den Primary (`products.by_photo.get`,
// photo-search-remote.ts): dort KI und Vergleich, hierher nur IDs + Ähnlichkeit. Gleiche Bedienung, gleiche Treffer.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import type { Product, Category } from '@/core/models/types';
import {
  runPhotoSearch, PhotoSearchAborted, PHOTO_SEARCH_GATE, photoSearchTargetSize,
  PHOTO_SEARCH_HINT, PHOTO_SEARCH_MAX_FILE_BYTES, type PhotoSearchResult, type PhotoSearchStage,
} from '@/core/ai/photo-search';
import { runRemotePhotoSearch, remotePhotoSearchMessage, type RemoteStage } from '@/core/ai/photo-search-remote';
import { primaryOnlyLocked } from '@/core/data/primary-only';
import { loadProductEmbeddings } from '@/core/ai/product-embeddings';

const STUFE: Record<PhotoSearchStage | RemoteStage, string> = {
  sending: 'Sending the photo to the main computer…',
  queued: 'Waiting for the main computer…',
  describing: 'Step 1 of 3 — describing the photo…',
  embedding: 'Step 2 of 3 — preparing the comparison…',
  comparing: 'Step 3 of 3 — comparing with your collection…',
};

/** Datei → verkleinerte JPEG-Data-URL (nur im Speicher). */
async function fotoLesen(file: File): Promise<string> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Please choose a JPEG, PNG or WebP photo.');
  if (file.size > PHOTO_SEARCH_MAX_FILE_BYTES) throw new Error('The photo is too large (max. 25 MB).');
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('The photo could not be read.')); i.src = url; });
    const { width, height } = photoSearchTargetSize(img.naturalWidth, img.naturalHeight);
    const c = document.createElement('canvas');
    c.width = width; c.height = height;
    c.getContext('2d')!.drawImage(img, 0, 0, width, height);
    return c.toDataURL('image/jpeg', 0.9);
  } finally { URL.revokeObjectURL(url); }
}

export function PhotoSearchModal({ open, onClose, products, categories }: {
  open: boolean; onClose: () => void; products: Product[]; categories: Category[];
}) {
  const navigate = useNavigate();
  const [foto, setFoto] = useState<string | null>(null);
  const [stufe, setStufe] = useState<PhotoSearchStage | RemoteStage | null>(null);
  const [fehler, setFehler] = useState<string | null>(null);
  const [ergebnis, setErgebnis] = useState<PhotoSearchResult | null>(null);
  const abbruch = useRef<AbortController | null>(null);
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const fern = primaryOnlyLocked();

  // Schließen = abbrechen + alles vergessen (Foto, Ergebnis)
  useEffect(() => { if (!open) { abbruch.current?.abort(); setFoto(null); setErgebnis(null); setFehler(null); setStufe(null); } }, [open]);
  useEffect(() => () => abbruch.current?.abort(), []);

  async function waehlen(file: File | undefined) {
    setFehler(null); setErgebnis(null);
    if (!file) return;
    try { setFoto(await fotoLesen(file)); } catch (e) { setFoto(null); setFehler(e instanceof Error ? e.message : String(e)); }
  }

  async function suchen() {
    if (!foto || abbruch.current) return;   // kein zweiter Start aus diesem Fenster
    const ac = new AbortController(); abbruch.current = ac;
    setFehler(null); setErgebnis(null);
    let frei: (() => void) | null = null;
    try {
      let r: PhotoSearchResult;
      if (fern) {
        r = await runRemotePhotoSearch(foto, { signal: ac.signal, onStage: setStufe });
      } else {
        frei = PHOTO_SEARCH_GATE.tryStart();   // eine Suche gleichzeitig am Primary — auch gegenüber PC2
        if (!frei) throw new Error('PHOTO_SEARCH_BUSY');
        r = await runPhotoSearch(foto, {
          signal: ac.signal, onStage: setStufe,
          // PERFORMANCE C3 — die Vektoren frisch aus der Datenbank (die Liste trägt sie nicht mehr).
          items: () => { const v = loadProductEmbeddings(); return products.map((p) => ({ id: p.id, embedding: v.get(p.id) ?? null, stockStatus: p.stockStatus })); },
        });
      }
      if (!ac.signal.aborted) setErgebnis(r);
    } catch (e) {
      if (!(e instanceof PhotoSearchAborted) && !ac.signal.aborted) setFehler(remotePhotoSearchMessage(e));
    } finally {
      setStufe(null); frei?.();
      if (abbruch.current === ac) abbruch.current = null;
    }
  }

  const laeuft = stufe !== null;
  return (
    <Modal open={open} onClose={onClose} title="Search by Photo" width={920}>
      <div data-photo-search data-photo-search-remote={fern ? '1' : '0'}>
        <p style={{ fontSize: 12, color: '#6B7280', marginBottom: 12 }} data-photo-search-hint>{PHOTO_SEARCH_HINT}</p>
        <div className="flex items-center gap-3" style={{ marginBottom: 12 }}>
          <input type="file" accept="image/jpeg,image/png,image/webp" disabled={laeuft} data-photo-search-file
            onChange={(e) => { void waehlen(e.target.files?.[0]); e.currentTarget.value = ''; }} />
          {foto && <img src={foto} alt="Photo to search" data-photo-search-preview style={{ height: 96, borderRadius: 6, border: '1px solid #E5E9EE' }} />}
          <div style={{ flex: 1 }} />
          {laeuft
            ? <Button variant="ghost" onClick={() => abbruch.current?.abort()} data-photo-search-cancel>Cancel</Button>
            : <Button variant="primary" disabled={!foto} onClick={() => void suchen()} data-photo-search-run>Search</Button>}
        </div>
        {laeuft && <p style={{ fontSize: 13, color: '#0F0F10' }} data-photo-search-progress>{STUFE[stufe!]}</p>}
        {fehler && <p style={{ fontSize: 13, color: '#AA6E6E' }} data-photo-search-error>{fehler}</p>}
        {ergebnis && (
          <div data-photo-search-results>
            <p style={{ fontSize: 12, color: '#6B7280', margin: '8px 0' }}>
              {ergebnis.hits.length === 0 ? 'No comparable items found.' : `${ergebnis.hits.length} most similar of ${ergebnis.compared} items with an AI photo description`}
              {ergebnis.withoutEmbedding > 0 ? ` · ${ergebnis.withoutEmbedding} without description not compared` : ''}
              {' · suggestions only — please check each item'}
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12, maxHeight: 520, overflowY: 'auto' }}>
              {ergebnis.hits.map((h) => {
                const p = byId.get(h.id);
                if (!p) return null;
                return (
                  <div key={h.id} data-photo-search-hit={h.id} data-sold={h.sold ? '1' : '0'} role="button" tabIndex={0}
                    onClick={() => { onClose(); navigate(`/collection/${h.id}`); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { onClose(); navigate(`/collection/${h.id}`); } }}
                    style={{ position: 'relative', cursor: 'pointer', border: '1px solid #E5E9EE', borderRadius: 8, padding: 8, opacity: h.sold ? 0.7 : 1 }}>
                    <div className="flex items-center justify-between" style={{ fontSize: 11, marginBottom: 6 }}>
                      <span style={{ color: '#6B7280' }}>Similarity {Math.round(h.score * 100)} %</span>
                      {h.sold && <span data-photo-search-sold style={{ background: '#0F0F10', color: '#FFFFFF', borderRadius: 999, padding: '2px 8px', fontWeight: 600 }}>SOLD</span>}
                    </div>
                    <ProductHoverCard product={p} categories={categories} />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
