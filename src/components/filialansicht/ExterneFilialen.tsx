// MULTI-BRANCH READ-ONLY — Stufe 5: die externen Filialen in der vorhandenen Filialauswahl (nur Owner/ADMIN,
// nur am Hauptrechner). Ein Klick startet den Nur-Lesen-Prozess dieser Filiale oder holt ihn nach vorn.
import { useCallback, useEffect, useState } from 'react';
import { Eye } from 'lucide-react';
import { isFilialansicht } from '@/core/filialansicht/modus';
import { isClientMode } from '@/core/bridge/client-mode';

export interface ExterneFilialeStand {
  filialId: string; name: string; ordner: string;
  erreichbar: boolean; stand: string | null; seq: number | null; offen: boolean;
}

function isTauri(): boolean {
  return !!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
}

export function standText(iso: string | null): string {
  if (!iso) return 'no snapshot yet';
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'updated just now';
  if (min < 60) return `updated ${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `updated ${h} h ago` : `updated ${Math.round(h / 24)} days ago`;
}

/** Liste nur für berechtigte Owner am Hauptrechner; sonst leer. */
export function useExterneFilialen(berechtigt: boolean): { liste: ExterneFilialeStand[]; neuLaden: () => void } {
  const [liste, setListe] = useState<ExterneFilialeStand[]>([]);
  const aktiv = berechtigt && isTauri() && !isFilialansicht() && !isClientMode();
  const neuLaden = useCallback(() => {
    if (!aktiv) { setListe([]); return; }
    void import('@tauri-apps/api/core')
      .then((c) => c.invoke<ExterneFilialeStand[]>('filialen_extern_liste'))
      .then(setListe)
      .catch(() => setListe([]));
  }, [aktiv]);
  useEffect(() => {
    neuLaden();
    if (!aktiv) return;
    const t = window.setInterval(neuLaden, 60_000);
    return () => window.clearInterval(t);
  }, [aktiv, neuLaden]);
  return { liste, neuLaden };
}

export function ExterneFilialenMenue({ liste, onGeoeffnet }: { liste: ExterneFilialeStand[]; onGeoeffnet: () => void }) {
  const [fehler, setFehler] = useState<string | null>(null);
  if (liste.length === 0) return null;
  const oeffnen = async (f: ExterneFilialeStand) => {
    setFehler(null);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('filialansicht_oeffnen', { filialId: f.filialId });
      onGeoeffnet();
    } catch (e) {
      setFehler(String(e instanceof Error ? e.message : e).slice(0, 160));
    }
  };
  return (
    <div style={{ borderTop: '1px solid #E5E9EE' }} data-externe-filialen>
      {liste.map((f) => (
        <div key={f.filialId} data-externe-filiale={f.name}
          className="cursor-pointer transition-colors"
          style={{ padding: '9px 14px', fontSize: 12, color: '#4B5563' }}
          onClick={() => void oeffnen(f)}
          onMouseEnter={(e) => (e.currentTarget.style.background = '#F2F7FA')}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
        >
          <div className="flex items-center gap-2">
            <Eye size={12} style={{ color: '#B7791F' }} />
            <span>{f.name}</span>
            {f.offen && <span style={{ fontSize: 9, color: '#715DE3' }}>open</span>}
          </div>
          <div style={{ fontSize: 10, color: f.erreichbar ? '#6B7280' : '#AA6E6E', marginLeft: 20 }}>
            Read only · {f.erreichbar ? standText(f.stand) : 'folder not reachable'}
          </div>
        </div>
      ))}
      {fehler && <div style={{ padding: '6px 14px', fontSize: 10, color: '#AA6E6E' }}>{fehler}</div>}
    </div>
  );
}
