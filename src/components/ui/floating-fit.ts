// Gemeinsame Positionierung schwebender Hover-Karten (Artikel-Vorschau in Auswahllisten, Artikelnamen-Hover, Inventur,
// Agenten-Transfer). EINE Regel für alle:
//   • die Karte ragt nie aus dem Fenster — weder oben, unten noch seitlich (Rand 8 px);
//   • nichts wird gekürzt: ist die Karte höher als das Fenster, wird sie auf Fensterhöhe begrenzt und scrollt innen;
//     weil Hover-Karten keine Maus annehmen (pointer-events: none), dreht dann das Mausrad die Karte statt der Seite;
//   • die gewohnte Lage (neben Liste/Zeiger) bleibt — korrigiert wird nur, was hinausragt.
import { useEffect, useLayoutEffect, useRef } from 'react';

export const FLOAT_MARGIN = 8;

/** Lage einer Karte (w × h) zum Zeiger (x, y) im Fenster (vw × vh): rechts unter dem Zeiger, sonst links bzw. darüber;
 *  immer im Fenster. Rein, damit sie prüfbar ist. */
export function hoverCardPosition(x: number, y: number, w: number, h: number, vw: number, vh: number): { left: number; top: number } {
  const m = FLOAT_MARGIN;
  const hh = Math.min(h, vh - 2 * m);
  let left = x + 18;
  if (left + w > vw - m) left = x - 18 - w;
  left = Math.max(m, Math.min(left, vw - w - m));
  let top = y + 12;
  if (top + hh > vh - m) top = y - 12 - hh;
  top = Math.max(m, Math.min(top, vh - hh - m));
  return { left, top };
}

/** Eine schwebende Karte (position: fixed) ganz ins Fenster holen. Antwort: true, wenn sie innen scrollt (höher als das Fenster). */
export function fitFloatingInWindow(el: HTMLElement): boolean {
  const m = FLOAT_MARGIN;
  const vw = window.innerWidth, vh = window.innerHeight;
  el.style.maxHeight = `${vh - 2 * m}px`;
  el.style.overflowY = 'auto';
  el.style.overflowX = 'hidden';
  // Breite nach dem Inhalt: erscheint die Scrollleiste, wird der Rahmen um sie breiter, statt die Karte rechts abzuschneiden.
  el.style.width = 'max-content';
  const r = el.getBoundingClientRect();
  if (r.right > vw - m || r.left < m) {
    el.style.right = 'auto';
    el.style.left = `${Math.max(m, Math.min(r.left, vw - r.width - m))}px`;
  }
  if (r.bottom > vh - m || r.top < m) {
    el.style.bottom = 'auto';
    el.style.top = `${Math.max(m, Math.min(r.top, vh - r.height - m))}px`;
  }
  return el.scrollHeight > el.clientHeight + 1;
}

/**
 * Hook für eine schwebende Karte: den zurückgegebenen Ref an das Element mit `position: fixed` hängen. Nach jedem
 * Rendern und bei jeder Größenänderung (Bild, nachgeladener Einstand) wird die Karte ins Fenster geholt; scrollt sie
 * innen, dreht das Mausrad sie, solange sie sichtbar ist.
 */
export function useFloatingFit<T extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<T | null>(null);
  type Beob = { el: T; ro: ResizeObserver | null; rad: (e: WheelEvent) => void; neu: () => void; scrollt: boolean };
  const beob = useRef<Beob | null>(null);
  const loesen = (b: Beob) => {
    b.ro?.disconnect();
    window.removeEventListener('wheel', b.rad, true);
    window.removeEventListener('resize', b.neu);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    const alt = beob.current;
    if (alt && alt.el !== el) { loesen(alt); beob.current = null; }
    if (!el) return;
    if (!beob.current) {
      const zustand: Beob = {
        el, ro: null, scrollt: false,
        rad: (e: WheelEvent) => {
          if (!zustand.scrollt || !el.isConnected) return;
          const vorher = el.scrollTop;
          el.scrollTop += e.deltaY;
          if (el.scrollTop !== vorher) e.preventDefault();
        },
        // Fenstergröße geändert, während die Karte offen ist: neu einpassen.
        neu: () => { if (el.isConnected) zustand.scrollt = fitFloatingInWindow(el); },
      };
      if (typeof ResizeObserver !== 'undefined') {
        zustand.ro = new ResizeObserver(zustand.neu);
        zustand.ro.observe(el);
      }
      window.addEventListener('wheel', zustand.rad, { capture: true, passive: false });
      window.addEventListener('resize', zustand.neu);
      beob.current = zustand;
    }
    beob.current.scrollt = fitFloatingInWindow(el);
  });
  useEffect(() => () => {
    const alt = beob.current;
    if (alt) { loesen(alt); beob.current = null; }
  }, []);
  return ref;
}
