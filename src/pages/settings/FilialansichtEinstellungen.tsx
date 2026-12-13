// MULTI-BRANCH READ-ONLY — Stufen 2 und 5: Einstellungen „Branch Views“ (nur ADMIN, nur am Hauptrechner).
//
// Oben: Abzüge DIESER Filiale (einmal einrichten: Austauschordner, Name, Passwort; danach automatisch).
// Unten: externe Filialen, die dieser Owner nur ansieht (Ordner der Filiale + Anzeigename). Das Filial-Passwort
// wird beim ersten Öffnen im Nur-Lesen-Fenster eingegeben und dort per Windows geschützt.
import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { usePermission } from '@/hooks/usePermission';
import { standText, type ExterneFilialeStand } from '@/components/filialansicht/ExterneFilialen';

interface Konfig { filialId: string; filialName: string; ordner: string; aktiv: boolean; seq: number }
interface Lauf {
  letzterAbzug: string | null; letzteSeq: number | null; letzterFehler: string | null; letzterVersuch: string | null;
  fotosAnzahl: number; fotosBytes: number; abzugBytes: number; vorgemerkt: boolean;
}
interface Status {
  eingerichtet: boolean; konfig: Konfig | null; lauf: Lauf; ordnerErreichbar: boolean;
  freiBytes: number | null; filialOrdner: string | null; primary: boolean;
}

const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;

const FEHLER: Record<string, string> = {
  FILIALABZUG_ORDNER_NICHT_ERREICHBAR: 'The folder is not reachable. Is Google Drive running?',
  FILIALABZUG_ORDNER_NICHT_BESCHREIBBAR: 'The folder cannot be written to.',
  FILIALABZUG_ORDNER_NICHT_LESBAR: 'The folder could not be read back.',
  FILIALABZUG_PASSWORT_ZU_KURZ: 'The password needs at least 8 characters.',
  FILIALABZUG_PASSWORT_FEHLT: 'Please enter a password.',
  FILIALABZUG_NAME_UNGUELTIG: 'Please enter a branch name (max. 80 characters).',
  FILIALABZUG_SPEICHER_KNAPP: 'Google Drive is almost full.',
  FILIALABZUG_KEINE_FILIALE_IM_ORDNER: 'No LATAIF branch folder found there.',
  FILIALABZUG_MEHRERE_FILIALEN_IM_ORDNER: 'Several branches found — please choose the branch folder itself (lataif-filiale-…).',
  FILIALABZUG_FILIALE_SCHON_EINGETRAGEN: 'This branch is already in the list.',
  FILIALABZUG_NUR_PRIMARY: 'Only on the main computer.',
};
function text(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  const k = Object.keys(FEHLER).find((x) => s.includes(x));
  return k ? FEHLER[k] : s.slice(0, 240);
}

async function ordnerWaehlen(): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const r = await open({ directory: true, multiple: false });
  return typeof r === 'string' ? r : null;
}

const feld = { width: '100%', padding: '7px 10px', border: '1px solid #D1D5DB', borderRadius: 8, fontSize: 13 } as const;
const zeile = { display: 'grid', gridTemplateColumns: '170px 1fr', gap: 10, alignItems: 'center', marginBottom: 10 } as const;

export function FilialansichtEinstellungen() {
  const { isOwner } = usePermission();
  const [st, setSt] = useState<Status | null>(null);
  const [ordner, setOrdner] = useState('');
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [erneuern, setErneuern] = useState(false);
  const [meldung, setMeldung] = useState<{ ok: boolean; t: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [externe, setExterne] = useState<ExterneFilialeStand[]>([]);
  const [exOrdner, setExOrdner] = useState('');
  const [exName, setExName] = useState('');

  const laden = useCallback(async () => {
    const s = await invoke<Status>('filialabzug_status');
    setSt(s);
    if (s.konfig) { setOrdner(s.konfig.ordner); setName(s.konfig.filialName); }
    setExterne(await invoke<ExterneFilialeStand[]>('filialen_extern_liste'));
  }, []);
  useEffect(() => { void laden().catch((e) => setMeldung({ ok: false, t: text(e) })); }, [laden]);

  const tun = async (f: () => Promise<unknown>, ok: string) => {
    setBusy(true); setMeldung(null);
    try { await f(); await laden(); setMeldung({ ok: true, t: ok }); }
    catch (e) { setMeldung({ ok: false, t: text(e) }); }
    finally { setBusy(false); }
  };

  if (!isOwner) return <Card><div style={{ padding: 20, fontSize: 13 }}>Only the owner (ADMIN) can manage branch views.</div></Card>;
  if (!st) return null;
  const lauf = st.lauf;
  const neu = !st.eingerichtet;

  return (
    <div style={{ display: 'grid', gap: 18 }} data-filialansicht-einstellungen>
      <Card>
        <div style={{ padding: 20 }}>
          <h3 style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>Snapshots of this branch</h3>
          <p style={{ fontSize: 12, color: '#6B7280', marginBottom: 14 }}>
            After saving, LATAIF writes an encrypted copy of this branch (database and photos) into a shared folder
            (e.g. Google Drive, “Mirror files”) — at most every 3 minutes and only after changes. The three newest copies are
            kept, older ones are removed automatically. Your work is never blocked by this.
          </p>
          <div style={zeile}>
            <span style={{ fontSize: 12 }}>Shared folder</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input style={feld} value={ordner} onChange={(e) => setOrdner(e.target.value)} data-fa-ordner placeholder="G:\My Drive\LATAIF" />
              <Button variant="secondary" onClick={() => void ordnerWaehlen().then((o) => o && setOrdner(o))}>Choose…</Button>
            </div>
          </div>
          <div style={zeile}>
            <span style={{ fontSize: 12 }}>Branch name</span>
            <input style={feld} value={name} onChange={(e) => setName(e.target.value)} data-fa-name placeholder="Yateem Center" />
          </div>
          {neu && (
            <>
              <div style={zeile}>
                <span style={{ fontSize: 12 }}>Branch password</span>
                <input type="password" style={feld} value={pw} onChange={(e) => setPw(e.target.value)} data-fa-passwort />
              </div>
              <div style={zeile}>
                <span style={{ fontSize: 12 }}>Repeat password</span>
                <input type="password" style={feld} value={pw2} onChange={(e) => setPw2(e.target.value)} data-fa-passwort2 />
              </div>
            </>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <Button data-fa-speichern disabled={busy || (neu && (pw.length < 8 || pw !== pw2))}
              onClick={() => void tun(() => invoke('filialabzug_einrichten', { ordner, filialName: name, passwort: neu ? pw : null }), 'Saved. The first snapshot is being written.')}>
              {neu ? 'Set up' : 'Save'}
            </Button>
            {!neu && (
              <>
                <Button variant="secondary" data-fa-jetzt disabled={busy} onClick={() => void tun(() => invoke('filialabzug_jetzt'), 'Snapshot is up to date.')}>Create now</Button>
                <Button variant="secondary" disabled={busy} onClick={() => void tun(() => invoke('filialabzug_aktiv', { aktiv: !st.konfig?.aktiv }), st.konfig?.aktiv ? 'Paused.' : 'Resumed.')}>
                  {st.konfig?.aktiv ? 'Pause' : 'Resume'}
                </Button>
              </>
            )}
          </div>
          {!neu && (
            <div style={{ marginTop: 16, fontSize: 12, color: '#374151', display: 'grid', gap: 4 }} data-fa-status>
              <div>Status: {st.konfig?.aktiv ? 'active' : 'paused'} · folder {st.ordnerErreichbar ? 'reachable' : 'NOT reachable'}{lauf.vorgemerkt ? ' · change pending' : ''}</div>
              <div>Last snapshot: {lauf.letzterAbzug ? `${new Date(lauf.letzterAbzug).toLocaleString()} (#${lauf.letzteSeq})` : '—'}{lauf.abzugBytes ? ` · ${mb(lauf.abzugBytes)}` : ''}</div>
              <div>Photos: {lauf.fotosAnzahl} ({mb(lauf.fotosBytes)}){st.freiBytes != null ? ` · free space: ${mb(st.freiBytes)}` : ''}</div>
              {lauf.letzterFehler && <div style={{ color: '#AA6E6E' }} data-fa-fehler>Last problem: {text(lauf.letzterFehler)}</div>}
              <div style={{ color: '#6B7280' }}>Branch folder: {st.filialOrdner}</div>
            </div>
          )}
          {!neu && (
            <div style={{ marginTop: 18, borderTop: '1px solid #E5E9EE', paddingTop: 14 }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Change branch password</div>
              <div style={zeile}>
                <span style={{ fontSize: 12 }}>New password</span>
                <input type="password" style={feld} value={pw} onChange={(e) => setPw(e.target.value)} />
              </div>
              <div style={zeile}>
                <span style={{ fontSize: 12 }}>Repeat password</span>
                <input type="password" style={feld} value={pw2} onChange={(e) => setPw2(e.target.value)} />
              </div>
              <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center', marginBottom: 10 }}>
                <input type="checkbox" checked={erneuern} onChange={(e) => setErneuern(e.target.checked)} />
                The old password was disclosed — also renew the key (all copies are re-encrypted automatically)
              </label>
              <Button variant="secondary" disabled={busy || pw.length < 8 || pw !== pw2}
                onClick={() => void tun(async () => { await invoke('filialabzug_passwort', { passwort: pw, erneuern }); setPw(''); setPw2(''); setErneuern(false); },
                  'Password changed. Enter the new password once in the owner’s branch view.')}>
                Change password
              </Button>
            </div>
          )}
        </div>
      </Card>

      <Card>
        <div style={{ padding: 20 }} data-externe-einstellungen>
          <h3 style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>Other branches (read only)</h3>
          <p style={{ fontSize: 12, color: '#6B7280', marginBottom: 14 }}>
            Branches you want to view. Choose the branch’s folder in the shared drive. The branch password is asked once
            when you open the branch; Windows then keeps it for your account. Your own data is never touched.
          </p>
          {externe.map((f) => (
            <div key={f.filialId} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid #F1F3F5', fontSize: 12 }}>
              <strong style={{ minWidth: 140 }}>{f.name}</strong>
              <span style={{ color: f.erreichbar ? '#6B7280' : '#AA6E6E', flex: 1 }}>{f.erreichbar ? standText(f.stand) : 'folder not reachable'} · {f.ordner}</span>
              <Button variant="secondary" onClick={() => void invoke('filialansicht_oeffnen', { filialId: f.filialId }).catch((e) => setMeldung({ ok: false, t: text(e) }))}>Open</Button>
              <Button variant="secondary" onClick={() => void tun(() => invoke('filialen_extern_entfernen', { filialId: f.filialId }), 'Removed.')}>Remove</Button>
            </div>
          ))}
          <div style={{ ...zeile, marginTop: 14 }}>
            <span style={{ fontSize: 12 }}>Branch folder</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input style={feld} value={exOrdner} onChange={(e) => setExOrdner(e.target.value)} data-ex-ordner placeholder="G:\My Drive\LATAIF\lataif-filiale-…" />
              <Button variant="secondary" onClick={() => void ordnerWaehlen().then((o) => o && setExOrdner(o))}>Choose…</Button>
            </div>
          </div>
          <div style={zeile}>
            <span style={{ fontSize: 12 }}>Display name</span>
            <input style={feld} value={exName} onChange={(e) => setExName(e.target.value)} data-ex-name placeholder="Babul Bahrain" />
          </div>
          <Button data-ex-hinzufuegen disabled={busy || !exOrdner || !exName.trim()}
            onClick={() => void tun(async () => { await invoke('filialen_extern_hinzufuegen', { ordner: exOrdner, name: exName }); setExOrdner(''); setExName(''); }, 'Branch added. It now appears in the branch selector.')}>
            Add branch
          </Button>
        </div>
      </Card>

      {meldung && <div data-fa-meldung style={{ fontSize: 12, color: meldung.ok ? '#2F855A' : '#AA6E6E' }}>{meldung.t}</div>}
    </div>
  );
}
