import { useRef, useState } from 'react';
import { Plus, X, Image as ImageIcon, Camera, RefreshCw, Crop } from 'lucide-react';
import { captureImage } from '@/core/media/capture-profile';
// Artikelfotos aus Kamera UND Galerie (Owner-Auftrag Purchase Edit): die Aufnahme geht durch denselben Normalisierer.
import { CameraCapture, cameraSupported } from '@/components/media/CameraCapture';
// v0.8.129 — Zuschnitt vor dem Speichern, nur wo `crop` gesetzt ist (vorerst Repairs New/Edit).
import { CropDialog, type CropResult } from '@/components/media/CropDialog';

interface ImageUploadProps {
  images: string[];
  onChange: (images: string[]) => void;
  maxImages?: number;
  disabled?: boolean;
  /** Vor dem Übernehmen zuschneiden; bestehende Fotos bekommen einen Zuschnitt-Knopf. Standard aus. */
  crop?: boolean;
}

export function ImageUpload({ images, onChange, maxImages = 6, disabled = false, crop = false }: ImageUploadProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [skipped, setSkipped] = useState(0);
  // Kamera fürs Anhängen (`at: null`) oder fürs Ersetzen eines Platzes (`at: i`).
  const [camera, setCamera] = useState<{ at: number | null } | null>(null);
  // PURCHASE-EDIT — ein Foto an SEINEM Platz ersetzen (das Titelbild bleibt Titelbild); dieselbe Aufnahme.
  const replaceRef = useRef<HTMLInputElement>(null);
  const [replaceAt, setReplaceAt] = useState<number | null>(null);
  // Ein offener Zuschnitt: das Foto und wer auf das Ergebnis wartet.
  const [cropReq, setCropReq] = useState<{ src: string; resolve: (r: CropResult) => void } | null>(null);
  const askCrop = (src: string) => new Promise<CropResult>((resolve) => setCropReq({ src, resolve }));
  // Ergebnis des Zuschnitts → normalisiertes Foto (derselbe Normalisierer); null = abgebrochen.
  async function cropFile(file: File, src?: string): Promise<string | null> {
    if (!crop) return captureImage(file);
    const url = src ?? URL.createObjectURL(file);
    try {
      const r = await askCrop(url);
      if (r.kind === 'cancel') return null;
      return captureImage(r.kind === 'crop' ? new File([r.blob], 'crop.png', { type: r.blob.type }) : file);
    } finally { if (!src) URL.revokeObjectURL(url); }
  }
  // Bestehendes Foto nachträglich zuschneiden: ersetzt den Platz nur bei „Apply“; Abbrechen/Ohne Zuschnitt ändern nichts.
  async function cropExisting(index: number) {
    const r = await askCrop(images[index]);
    if (r.kind !== 'crop') return;
    try { replaceImage(index, await captureImage(new File([r.blob], 'crop.png', { type: r.blob.type }))); setSkipped(0); } catch { setSkipped(1); }
  }

  // POST-PARITY R7B PP-12 — das Aufnahmeprofil steht an EINER Stelle (`capture-profile.ts`). Eine
  // unlesbare Datei wird übersprungen und genannt, statt die gültigen mitzureißen.
  async function handleFiles(files: FileList | File[] | null) {
    if (!files || disabled) return;
    const remaining = maxImages - images.length;
    const toProcess = Array.from(files).slice(0, remaining);
    const newImages: string[] = [];
    let unreadable = 0;
    for (const file of toProcess) {
      if (!file.type.startsWith('image/')) { unreadable++; continue; }
      try {
        const url = await cropFile(file);
        if (url) newImages.push(url);
      } catch {
        unreadable++;
      }
    }
    setSkipped(unreadable);
    if (newImages.length) onChange([...images, ...newImages]);
  }

  function removeImage(index: number) {
    onChange(images.filter((_, i) => i !== index));
  }

  function replaceImage(index: number, url: string) {
    onChange(images.map((src, i) => (i === index ? url : src)));
  }

  async function replaceFromFile(file: File | undefined, index: number | null) {
    if (!file || index === null || disabled) return;
    if (!file.type.startsWith('image/')) { setSkipped(1); return; }
    try {
      const url = await cropFile(file);
      if (url) replaceImage(index, url);
      setSkipped(0);
    } catch {
      setSkipped(1);
    }
  }

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
        {images.map((src, i) => (
          <div key={i} className="relative rounded-lg" style={{ aspectRatio: '1', overflow: 'hidden', border: '1px solid #E5E9EE' }}>
            <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            {!disabled && (
              <button
                onClick={() => removeImage(i)}
                className="absolute cursor-pointer flex items-center justify-center rounded-full transition-opacity"
                style={{ top: 4, right: 4, width: 22, height: 22, background: '#FFFFFF', border: '1px solid #D5D9DE', color: '#DC2626' }}
                onMouseEnter={e => (e.currentTarget.style.opacity = '1')}
              >
                <X size={12} />
              </button>
            )}
            {!disabled && (
              <div className="absolute flex" style={{ bottom: 4, left: 4, gap: 4 }}>
                <button type="button" title="Replace photo" data-image-upload-replace={i}
                  onClick={() => { setReplaceAt(i); replaceRef.current?.click(); }}
                  className="cursor-pointer flex items-center justify-center rounded-full"
                  style={{ width: 22, height: 22, background: '#FFFFFF', border: '1px solid #D5D9DE', color: '#0F0F10' }}>
                  <RefreshCw size={11} />
                </button>
                {crop && (
                  <button type="button" title="Crop photo" data-image-upload-crop={i}
                    onClick={() => void cropExisting(i)}
                    className="cursor-pointer flex items-center justify-center rounded-full"
                    style={{ width: 22, height: 22, background: '#FFFFFF', border: '1px solid #D5D9DE', color: '#0F0F10' }}>
                    <Crop size={11} />
                  </button>
                )}
                {cameraSupported() && (
                  <button type="button" title="Replace with camera" data-image-upload-replace-camera={i}
                    onClick={() => setCamera({ at: i })}
                    className="cursor-pointer flex items-center justify-center rounded-full"
                    style={{ width: 22, height: 22, background: '#FFFFFF', border: '1px solid #D5D9DE', color: '#0F0F10' }}>
                    <Camera size={11} />
                  </button>
                )}
              </div>
            )}
          </div>
        ))}

        {images.length < maxImages && !disabled && (
          <div
            className="rounded-lg flex flex-col items-center justify-center cursor-pointer transition-all duration-200"
            style={{
              aspectRatio: '1',
              border: `1px dashed ${dragOver ? '#0F0F10' : '#D5D9DE'}`,
              background: dragOver ? 'rgba(198,163,109,0.04)' : 'transparent',
              color: dragOver ? '#0F0F10' : '#6B7280',
            }}
            onClick={() => inputRef.current?.click()}
            onDragOver={e => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={e => { e.preventDefault(); setDragOver(false); handleFiles(e.dataTransfer.files); }}
            onMouseEnter={e => (e.currentTarget.style.borderColor = '#0F0F10')}
            onMouseLeave={e => { if (!dragOver) e.currentTarget.style.borderColor = '#D5D9DE'; }}
          >
            <Plus size={20} />
            <span style={{ fontSize: 10, marginTop: 4 }}>Add Photo</span>
          </div>
        )}
        {images.length < maxImages && !disabled && cameraSupported() && (
          <div
            className="rounded-lg flex flex-col items-center justify-center cursor-pointer transition-all duration-200"
            style={{ aspectRatio: '1', border: '1px dashed #D5D9DE', color: '#6B7280' }}
            onClick={() => setCamera({ at: null })}
            data-image-upload-camera
          >
            <Camera size={20} />
            <span style={{ fontSize: 10, marginTop: 4 }}>Take Photo</span>
          </div>
        )}
      </div>
      <CameraCapture open={camera !== null} onClose={() => setCamera(null)} fullResolution={crop}
        onCapture={(shot) => {
          const at = camera?.at ?? null;
          void (async () => {
            let url: string | null = shot;
            if (crop) {
              const r = await askCrop(shot);
              // Mit Zuschnitt kommt das Kamerabild in voller Auflösung: erst zuschneiden, dann normalisieren —
              // auch „Without cropping“ geht durch den Normalisierer.
              url = r.kind === 'cancel' ? null
                : await captureImage(r.kind === 'crop' ? new File([r.blob], 'crop.png', { type: r.blob.type }) : new File([await (await fetch(shot)).blob()], 'camera.jpg', { type: 'image/jpeg' }));
            }
            if (!url) return;
            if (at !== null) replaceImage(at, url);
            else if (images.length < maxImages) onChange([...images, url]);
          })();
        }} />
      {cropReq && (
        <CropDialog src={cropReq.src} onDone={(r) => { const req = cropReq; setCropReq(null); req.resolve(r); }} />
      )}

      {skipped > 0 && (
        <p data-image-upload-skipped={skipped} style={{ fontSize: 11, marginTop: 6, color: '#DC2626' }}>
          {skipped === 1 ? '1 file could not be read as a photo and was skipped.' : `${skipped} files could not be read as photos and were skipped.`}
        </p>
      )}

      {images.length === 0 && disabled && (
        <div className="flex items-center justify-center rounded-lg" style={{ height: 120, border: '1px solid #E5E9EE', background: '#F2F7FA' }}>
          <ImageIcon size={32} strokeWidth={1} style={{ color: '#6B7280' }} />
        </div>
      )}

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        style={{ display: 'none' }}
        // Wie beim Ersetzen: das Feld nach dem Einlesen leeren — sonst meldet der Browser dieselbe Datei kein zweites
        // Mal (z. B. nach „Fotos inzwischen geändert — bitte erneut vornehmen" oder nach Entfernen und erneutem Hinzufügen).
        onChange={e => { const files = e.target.files ? Array.from(e.target.files) : null; e.target.value = ''; void handleFiles(files); }}
      />
      <input
        ref={replaceRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={e => { const at = replaceAt; void replaceFromFile(e.target.files?.[0], at); e.target.value = ''; setReplaceAt(null); }}
      />
    </div>
  );
}
