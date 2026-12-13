// MULTI-BRANCH READ-ONLY — Stufe 4: Leiste „Filiale X — nur lesen — Stand 14:05 · Aktualisieren“.
//
// Alle 3 Minuten (und per Knopf) wird nach einem neueren gültigen Abzug gefragt. Gibt es einen, lädt das
// Fenster neu — dieselbe Seite (die Adresse bleibt), die Datenbank kommt aus dem bereits geprüften Abzug.
import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { filialansicht } from '@/core/filialansicht/modus';
import { geladenerStand, type Geladenes } from './FilialansichtTor';

const TAKT_MS = 3 * 60 * 1000;

function uhrzeit(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function alter(iso: string): string {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

export function FilialansichtLeiste() {
  const ziel = filialansicht();
  const [stand, setStand] = useState<Geladenes | null>(geladenerStand);
  const [hinweis, setHinweis] = useState<string | null>(null);
  const [, tick] = useState(0);

  const pruefen = useCallback(async (manuell: boolean) => {
    try {
      const g = await invoke<Geladenes>('filialansicht_laden');
      if (g.neu) { window.location.reload(); return; }
      setStand(g);
      setHinweis(manuell ? 'Already up to date.' : null);
    } catch (e) {
      setHinweis(`Refresh failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
    }
  }, []);

  useEffect(() => {
    const t = window.setInterval(() => { void pruefen(false); }, TAKT_MS);
    const u = window.setInterval(() => tick((x) => x + 1), 30_000);
    return () => { window.clearInterval(t); window.clearInterval(u); };
  }, [pruefen]);

  // Stufe 5 — auf allen Seiten: Neu-, Bearbeiten-, Löschen- und Buchungsknöpfe ausblenden (Bedienung). Die
  // Schreibsperre greift unabhängig davon in Datenbank, Rust und Rechten; ein verbliebener Knopf kann nichts ändern.
  useEffect(() => {
    const MUSTER = /^\+?\s*(new|add|edit|delete|remove|create|record|import|duplicate|save|cancel invoice|refund|pay|mark as|convert|return|restore)\b/i;
    const ausblenden = () => {
      for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('button'))) {
        if (b.closest('[data-filialansicht-leiste]')) continue;
        const text = (b.textContent || b.getAttribute('aria-label') || b.title || '').trim();
        const weg = MUSTER.test(text);
        if (weg && b.style.display !== 'none') { b.style.display = 'none'; b.setAttribute('data-nur-lesen-ausgeblendet', '1'); }
        else if (!weg && b.hasAttribute('data-nur-lesen-ausgeblendet')) { b.style.display = ''; b.removeAttribute('data-nur-lesen-ausgeblendet'); }
      }
    };
    ausblenden();
    const o = new MutationObserver(ausblenden);
    o.observe(document.body, { childList: true, subtree: true });
    return () => o.disconnect();
  }, []);

  if (!ziel) return null;
  return (
    <div data-filialansicht-leiste
      style={{
        position: 'fixed', top: 10, right: 16, zIndex: 9000, display: 'flex', alignItems: 'center', gap: 10,
        padding: '6px 12px', borderRadius: 999, background: '#FFF7E6', border: '1px solid #F2C46D',
        fontSize: 12, color: '#7A4F01', boxShadow: '0 4px 14px rgba(0,0,0,0.08)',
      }}>
      <strong>{ziel.name}</strong>
      <span style={{ letterSpacing: '0.06em', fontWeight: 600 }}>READ ONLY</span>
      {stand && (
        <span data-filialansicht-stand title={`Snapshot #${stand.seq} · ${stand.quelle === 'offline' ? 'offline copy' : 'branch folder'}`}>
          as of {uhrzeit(stand.erstellt)} ({alter(stand.erstellt)}){stand.quelle === 'offline' ? ' · offline' : ''}
        </span>
      )}
      <button type="button" data-filialansicht-aktualisieren onClick={() => void pruefen(true)}
        style={{ background: 'transparent', border: '1px solid #E0B25C', borderRadius: 999, padding: '2px 10px', cursor: 'pointer', color: '#7A4F01', fontSize: 12 }}>
        Refresh
      </button>
      {hinweis && <span style={{ color: '#8A6D3B' }}>{hinweis}</span>}
    </div>
  );
}
