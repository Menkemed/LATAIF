// v0.8.119 — Search by Photo (Collections). Kern: src/core/ai/photo-search.ts.
// Foto wählen → Vorschau → „Search" → Fortschritt (Abbrechen möglich) → bis zu 20 Treffer als Detailkarten
// (ProductHoverCard), verfügbare zuerst, verkaufte markiert. Foto, Beschreibung und Suchvektor bleiben nur im
// Speicher dieses Dialogs und verschwinden mit ihm. Nur am Primary (die Artikel-Embeddings liegen nur dort).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { ProductHoverCard } from '@/components/products/ProductHoverCard';
import type { Product, Category } from '@/core/models/types';
import {
  runPhotoSearch, PhotoSearchAborted, PhotoSearchGate, photoSearchTargetSize,
  PHOTO_SEARCH_HINT, PHOTO_SEARCH_MAX_FILE_BYTES, type PhotoSearchResult, type PhotoSearchStage,
} from '@/core/ai/photo-search';

const gate = new PhotoSearchGate();   // eine Suche gleichzeitig — auch über erneut geöffnete Dialoge

const STUFE: Record<PhotoSearchStage, string> = {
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
  const [stufe, setStufe] = useState<PhotoSearchStage | null>(null);
  const [fehler, setFehler] = useState<string | null>(null);
  const [ergebnis, setErgebnis] = useState<PhotoSearchResult | null>(null);
  const abbruch = useRef<AbortController | null>(null);
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  // Schließen = abbrechen + alles vergessen (Foto, Ergebnis)
  useEffect(() => { if (!open) { abbruch.current?.abort(); setFoto(null); setErgebnis(null); setFehler(null); setStufe(null); } }, [open]);
  useEffect(() => () => abbruch.current?.abort(), []);

  async function waehlen(file: File | undefined) {
    setFehler(null); setErgebnis(null);
    if (!file) return;
    try { setFoto(await fotoLesen(file)); } catch (e) { setFoto(null); setFehler(e instanceof Error ? e.message : String(e)); }
  }

  async function suchen() {
    if (!foto) return;
    const frei = gate.tryStart();
    if (!frei) { setFehler('A photo search is already running.'); return; }
    const ac = new AbortController(); abbruch.current = ac;
    setFehler(null); setErgebnis(null);
    try {
      const r = await runPhotoSearch(foto, {
        signal: ac.signal, onStage: setStufe,
        items: () => products.map((p) => ({ id: p.id, embedding: p.imageEmbedding ?? null, stockStatus: p.stockStatus })),
      });
      if (!ac.signal.aborted) setErgebnis(r);
    } catch (e) {
      if (!(e instanceof PhotoSearchAborted) && !ac.signal.aborted) {
        const m = e instanceof Error ? e.message : String(e);
        setFehler(/No API key/i.test(m) ? 'AI is not set up on this computer (Settings → AI).' : `Search failed — nothing was saved. (${m.slice(0, 160)})`);
      }
    } finally {
      setStufe(null); frei();
      if (abbruch.current === ac) abbruch.current = null;
    }
  }

  const laeuft = stufe !== null;
  return (
    <Modal open={open} onClose={onClose} title="Search by Photo" width={920}>
      <div data-photo-search>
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
