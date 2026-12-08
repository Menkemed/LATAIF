import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { CAPTURE_MAX_DIM } from '@/core/media/capture-profile';

// v0.8.129 — Zuschnitt vor dem Speichern (Owner 08.12., vorerst nur Repairs New/Edit).
// Gespeichert wird NUR der bestätigte Ausschnitt; er läuft danach durch denselben Normalisierer wie jedes Foto
// (`captureImage`). Abbrechen ändert nichts. „Ohne Zuschnitt" nimmt das Foto unverändert.
export type CropResult = { kind: 'crop'; blob: Blob } | { kind: 'original' } | { kind: 'cancel' };

type Format = 'square' | 'portrait' | 'free';
const FORMATS: Array<{ id: Format; label: string }> = [
  { id: 'square', label: 'Square' }, { id: 'portrait', label: 'Portrait 3:4' }, { id: 'free', label: 'Original ratio' },
];
const STAGE_H = 420;
const PAD = 24;
const MAX_ZOOM = 5;
// Ausgabe direkt in der Zielgröße des Aufnahmeprofils (längste Seite ≤ 800 px) und VERLUSTFREI (PNG): die einzige
// Komprimierung bleibt die bestehende — `captureImage` (JPEG) am Rechner, danach das Größenprofil (`size-profile.ts`,
// Hauptbild 60/30 KB, Vorschau 10 KB) beim Speichern. Kein zusätzliches Zwischen-JPEG.
const MAX_OUT = CAPTURE_MAX_DIM;

export function CropDialog({ src, onDone }: { src: string; onDone: (r: CropResult) => void }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [stageW, setStageW] = useState(0);
  const [format, setFormat] = useState<Format>('square');
  const [zoom, setZoom] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [preview, setPreview] = useState('');
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  useLayoutEffect(() => { setStageW(stageRef.current?.clientWidth ?? 0); }, []);
  // Esc bricht nur den Zuschnitt ab — nicht das Fenster dahinter (New Repair), dessen Eingaben bleiben.
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); doneRef.current({ kind: 'cancel' }); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Rahmen: so groß wie möglich im Format; „Original ratio" = Seitenverhältnis des Fotos (bei 100 % das ganze Bild).
  const frame = (() => {
    if (!nat || !stageW) return { x: 0, y: 0, w: 0, h: 0 };
    const ar = format === 'square' ? 1 : format === 'portrait' ? 3 / 4 : nat.w / nat.h;
    let h = STAGE_H - 2 * PAD, w = h * ar;
    if (w > stageW - 2 * PAD) { w = stageW - 2 * PAD; h = w / ar; }
    return { x: (stageW - w) / 2, y: (STAGE_H - h) / 2, w, h };
  })();
  const base = nat ? Math.max(frame.w / nat.w, frame.h / nat.h) : 1;
  const scale = base * zoom;

  // Das Bild deckt den Rahmen immer ganz ab — kein leerer Rand im gespeicherten Ausschnitt.
  const clamp = (p: { x: number; y: number }, sc: number) => {
    if (!nat) return p;
    return {
      x: Math.min(frame.x, Math.max(frame.x + frame.w - nat.w * sc, p.x)),
      y: Math.min(frame.y, Math.max(frame.y + frame.h - nat.h * sc, p.y)),
    };
  };

  const reset = () => {
    if (!nat) return;
    setZoom(1);
    setPos({ x: frame.x + (frame.w - nat.w * base) / 2, y: frame.y + (frame.h - nat.h * base) / 2 });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(reset, [nat, stageW, format]);

  const zoomAt = (next: number, cx: number, cy: number) => {
    const z = Math.min(MAX_ZOOM, Math.max(1, next));
    const o = base * zoom, n = base * z;
    setZoom(z);
    setPos(clamp({ x: cx - (cx - pos.x) * n / o, y: cy - (cy - pos.y) * n / o }, n));
  };

  // Mausrad nativ (nicht passiv), damit die Seite dahinter nicht scrollt.
  const zoomRef = useRef(zoomAt);
  zoomRef.current = zoomAt;
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomRef.current(zoomNow.current * Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  const zoomNow = useRef(zoom);
  zoomNow.current = zoom;

  const cropCanvas = (): HTMLCanvasElement | null => {
    const img = imgRef.current;
    if (!img || !nat || !frame.w) return null;
    const p = clamp(pos, scale);
    const sx = (frame.x - p.x) / scale, sy = (frame.y - p.y) / scale, sw = frame.w / scale, sh = frame.h / scale;
    const k = Math.min(1, MAX_OUT / Math.max(sw, sh));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * k));
    c.height = Math.max(1, Math.round(sh * k));
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c;
  };

  // Live-Vorschau genau dessen, was gespeichert wird.
  useEffect(() => {
    const t = setTimeout(() => {
      const c = cropCanvas();
      if (!c) return;
      setPreview(c.toDataURL('image/jpeg', 0.85));
    }, 80);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos, zoom, format, nat, stageW]);

  const confirm = () => {
    const c = cropCanvas();
    if (!c) return;
    c.toBlob((b) => { if (b) onDone({ kind: 'crop', blob: b }); }, 'image/png');
  };

  const p = clamp(pos, scale);
  const btn = (primary = false): React.CSSProperties => ({
    padding: '8px 14px', fontSize: 13, borderRadius: 8, cursor: 'pointer',
    border: `1px solid ${primary ? '#0F0F10' : '#D5D9DE'}`, background: primary ? '#0F0F10' : '#FFFFFF', color: primary ? '#FFFFFF' : '#0F0F10',
  });

  return createPortal(
    <div data-crop-dialog style={{ position: 'fixed', inset: 0, zIndex: 10050, background: 'rgba(15,15,16,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#FFFFFF', borderRadius: 12, border: '1px solid #D5D9DE', padding: '18px 20px', display: 'flex', gap: 20, maxWidth: '96vw' }}>
        <div style={{ width: 560, maxWidth: '70vw' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <span style={{ fontSize: 16, fontWeight: 600 }}>Crop photo</span>
            <button type="button" title="Cancel" data-crop-cancel onClick={() => onDone({ kind: 'cancel' })}
              style={{ border: 0, background: 'none', cursor: 'pointer', color: '#6B7280' }}><X size={18} /></button>
          </div>
          <div ref={stageRef} data-crop-stage
            style={{ position: 'relative', height: STAGE_H, background: '#1B1C1F', borderRadius: 8, overflow: 'hidden', cursor: drag.current ? 'grabbing' : 'grab', userSelect: 'none', touchAction: 'none' }}
            onPointerDown={(e) => { drag.current = { px: e.clientX, py: e.clientY, x: p.x, y: p.y }; e.currentTarget.setPointerCapture(e.pointerId); }}
            onPointerMove={(e) => { const d = drag.current; if (d) setPos(clamp({ x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }, scale)); }}
            onPointerUp={() => { drag.current = null; }}
            onDoubleClick={reset}>
            <img ref={imgRef} src={src} alt="" draggable={false}
              onLoad={(e) => setNat({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
              style={{ position: 'absolute', left: 0, top: 0, maxWidth: 'none', transformOrigin: '0 0', pointerEvents: 'none',
                transform: `translate(${p.x}px, ${p.y}px) scale(${scale})`, visibility: nat ? 'visible' : 'hidden' }} />
            <div style={{ position: 'absolute', left: frame.x, top: frame.y, width: frame.w, height: frame.h, border: '2px solid #FFFFFF',
              boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)', pointerEvents: 'none' }} />
          </div>
          <p style={{ fontSize: 11, color: '#6B7280', marginTop: 6 }}>Mouse wheel = zoom · drag = move · double-click = reset</p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, fontSize: 13 }}>
            <span>−</span>
            <input type="range" min={100} max={MAX_ZOOM * 100} step={1} value={Math.round(zoom * 100)} data-crop-zoom style={{ flex: 1 }}
              onChange={(e) => zoomAt(Number(e.target.value) / 100, frame.x + frame.w / 2, frame.y + frame.h / 2)} />
            <span>+</span>
            <span style={{ width: 48, textAlign: 'right' }} data-crop-zoom-value>{Math.round(zoom * 100)} %</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, fontSize: 13 }}>
            <span>Format</span>
            <div style={{ display: 'inline-flex', border: '1px solid #D5D9DE', borderRadius: 8, overflow: 'hidden' }}>
              {FORMATS.map((f) => (
                <button key={f.id} type="button" data-crop-format={f.id} aria-pressed={format === f.id} onClick={() => setFormat(f.id)}
                  style={{ border: 0, padding: '6px 12px', fontSize: 13, cursor: 'pointer', background: format === f.id ? '#0F0F10' : '#FFFFFF', color: format === f.id ? '#FFFFFF' : '#0F0F10' }}>
                  {f.label}
                </button>
              ))}
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 16 }}>
            <button type="button" data-crop-original style={btn()} onClick={() => onDone({ kind: 'original' })}>Without cropping</button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" data-crop-reset style={btn()} onClick={reset}>Reset</button>
              <button type="button" data-crop-confirm style={btn(true)} onClick={confirm}>Apply</button>
            </div>
          </div>
        </div>
        <div style={{ width: 220 }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: '#374151', display: 'block', marginBottom: 8, marginTop: 34 }}>Saved as</span>
          <div style={{ width: 220, height: 220, background: '#F2F7FA', border: '1px solid #E5E9EE', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
            {preview && <img src={preview} alt="" data-crop-preview style={{ maxWidth: '100%', maxHeight: '100%' }} />}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
