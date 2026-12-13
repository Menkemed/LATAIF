// MULTI-BRANCH READ-ONLY — Stufe 4: Eingang des Nur-Lesen-Prozesses.
//
// Reihenfolge: Filiale prüfen → (einmal) Filial-Passwort → neuesten gültigen Abzug laden → Version prüfen →
// Datenbank nur im Speicher öffnen → Nur-Lesen-Sitzung → dieselbe Oberfläche wie das Hauptprogramm.
import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { sitzungAufbauen } from '@/core/filialansicht/sitzung';
import { filialansicht } from '@/core/filialansicht/modus';
import { versionNeuer } from '@/core/filialansicht/schema-kompat';

interface Info {
  filialId: string; name: string; ordner: string; ordnerErreichbar: boolean;
  entsperrt: boolean; neuerSchluessel: boolean; appVersion: string;
}
export interface Geladenes {
  seq: number; erstellt: string; filialName: string; appVersion: string; dbGroesse: number;
  quelle: 'drive' | 'offline'; neu: boolean; abgelehnt: string[];
}

/** Zuletzt geladener Stand — für die Leiste. */
export let geladenerStand: Geladenes | null = null;

function fehlerText(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  if (s.includes('FILIALANSICHT_SCHEMA_INKOMPATIBEL') && s.includes('KEINE_LATAIF_DATENBANK')) return 'The branch snapshot does not contain a LATAIF database. Nothing was opened.';
  if (s.includes('FILIALANSICHT_SCHEMA_INKOMPATIBEL')) return `The branch data has a database structure this LATAIF cannot read (${s.split(' — ')[1] ?? ''}).`;
  if (s.includes('FILIALANSICHT_NICHT_BERECHTIGT')) return 'This branch is not registered on this computer. Branch views open only from LATAIF (branch selector) after the owner has added the branch.';
  if (s.includes('FILIALABZUG_FALSCHES_PASSWORT')) return 'Wrong password for this branch.';
  if (s.includes('FILIALANSICHT_SCHLUESSELDATEI_FEHLT')) return 'The branch folder is not reachable and there is no offline copy yet. Check that Google Drive is running.';
  if (s.includes('FILIALANSICHT_KEIN_ABZUG')) return 'No snapshot from this branch yet. The branch creates one within a few minutes after its next save.';
  if (s.includes('FILIALANSICHT_NEUER_SCHLUESSEL')) return 'The branch has renewed its key. Please enter the current branch password.';
  if (s.includes('FILIALANSICHT_KEIN_GUELTIGER_ABZUG')) return 'No valid snapshot found (damaged or incomplete files were rejected).';
  if (s.includes('FILIALABZUG_DPAPI_ANDERES_KONTO')) return 'This Windows account cannot open the stored key. Please enter the branch password.';
  return s.slice(0, 300);
}

export function FilialansichtTor({ onReady }: { onReady: () => void }) {
  const ziel = filialansicht();
  const [info, setInfo] = useState<Info | null>(null);
  const [phase, setPhase] = useState<'pruefen' | 'passwort' | 'laden' | 'fehler'>('pruefen');
  const [fehler, setFehler] = useState<string | null>(null);
  const [passwort, setPasswort] = useState('');

  const laden = useCallback(async () => {
    setPhase('laden');
    setFehler(null);
    try {
      const i = await invoke<Info>('filialansicht_info');
      setInfo(i);
      if (!i.entsperrt) { setPhase('passwort'); return; }
      const g = await invoke<Geladenes>('filialansicht_laden');
      // Versionsnummern allein sperren nicht: entscheidend ist, ob diese App das Schema des Abzugs lesen kann
      // (Öffnen + Migrationen im Speicher). Nur wenn das scheitert und der Abzug neuer ist, Hinweis auf ein Update.
      const buf = await invoke<ArrayBuffer>('filialansicht_db');
      const { initDatabaseFromSnapshot } = await import('@/core/db/database');
      const abzugNeuer = versionNeuer(g.appVersion, i.appVersion);
      try {
        await initDatabaseFromSnapshot(new Uint8Array(buf), { abzugNeuer });
      } catch (e) {
        // Update-Hinweis nur, wenn der Abzug von einer NEUEREN App stammt — bei einem älteren hilft ein Update hier nicht.
        if (abzugNeuer) throw new Error(`The data of this branch (LATAIF ${g.appVersion}) cannot be read by LATAIF ${i.appVersion} on this computer. Please update LATAIF here. (${fehlerText(e)})`);
        throw e;
      }
      await sitzungAufbauen();
      geladenerStand = g;
      onReady();
    } catch (e) {
      const t = fehlerText(e);
      if (t.startsWith('The branch has renewed')) { setPhase('passwort'); setFehler(t); return; }
      setFehler(t);
      setPhase('fehler');
    }
  }, [onReady]);

  useEffect(() => { void laden(); }, [laden]);

  const entsperren = async () => {
    setFehler(null);
    try {
      await invoke('filialansicht_entsperren', { passwort });
      setPasswort('');
      await laden();
    } catch (e) {
      setFehler(fehlerText(e));
    }
  };

  return (
    <div className="flex items-center justify-center" style={{ height: '100vh', width: '100vw', background: '#F2F7FA' }}>
      <div className="text-center" style={{ maxWidth: 440 }} data-filialansicht-tor={phase}>
        <h1 className="font-display gold-gradient" style={{ fontSize: 28, letterSpacing: '0.25em', marginBottom: 8 }}>LATAIF</h1>
        <div style={{ fontSize: 14, color: '#0F0F10', fontWeight: 600 }}>{ziel?.name ?? 'Branch'}</div>
        <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 20, letterSpacing: '0.08em' }}>READ ONLY</div>
        {phase === 'passwort' && (
          <form onSubmit={(e) => { e.preventDefault(); void entsperren(); }}>
            <div style={{ fontSize: 12, color: '#4B5563', marginBottom: 10 }}>
              Enter the password of this branch once. Windows then keeps it for your account.
            </div>
            <input
              type="password" autoFocus value={passwort} onChange={(e) => setPasswort(e.target.value)}
              data-filialansicht-passwort
              style={{ width: 260, padding: '8px 12px', border: '1px solid #D1D5DB', borderRadius: 8, fontSize: 13 }}
            />
            <div style={{ marginTop: 12 }}>
              <button type="submit" data-filialansicht-entsperren disabled={passwort.length === 0}
                style={{ padding: '8px 18px', background: '#715DE3', color: '#FFF', border: 'none', borderRadius: 8, fontSize: 13, cursor: 'pointer' }}>
                Open
              </button>
            </div>
          </form>
        )}
        {(phase === 'pruefen' || phase === 'laden') && (
          <div className="animate-shimmer" style={{ width: 120, height: 1, margin: '0 auto', borderRadius: 1 }} />
        )}
        {fehler && <p data-filialansicht-fehler style={{ color: '#AA6E6E', fontSize: 13, marginTop: 16 }}>{fehler}</p>}
        {phase === 'fehler' && (
          <button type="button" onClick={() => void laden()} data-filialansicht-erneut
            style={{ marginTop: 12, padding: '6px 16px', background: '#FFF', border: '1px solid #D1D5DB', borderRadius: 8, fontSize: 12, cursor: 'pointer' }}>
            Try again
          </button>
        )}
        {info && !info.ordnerErreichbar && phase !== 'fehler' && (
          <p style={{ color: '#6B7280', fontSize: 11, marginTop: 14 }}>Branch folder not reachable — showing the offline copy if available.</p>
        )}
      </div>
    </div>
  );
}
