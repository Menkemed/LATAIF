// MULTI-BRANCH READ-ONLY — Stufe 0 (Plan V4, docs/ai/plan-filial-ansicht.md).
//
// Eigener Einstieg des Nur-Lesen-Startmodus `lataif.exe --filialansicht`. Er importiert bewusst NICHTS aus der
// Hauptanwendung (kein App.tsx, keine Stores, keine Datenbank, kein Abgleich, keine Bridge, keine Automatik): In
// Stufe 0 zeigt das Fenster nur, dass es getrennt läuft. Die Oberfläche der Filiale folgt erst in Stufe 4.
import { invoke } from '@tauri-apps/api/core';

interface FilialansichtStatus {
  mode: string;
  identifier: string;
  pid: number;
  appDataDir: string;
  appLocalDataDir: string;
  webviewDataDir: string;
  instanceLock: string;
}

const root = document.getElementById('filialansicht')!;
root.style.cssText = 'font-family: system-ui, sans-serif; padding: 32px; color: #222;';

function zeile(name: string, wert: string): string {
  const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
  return `<tr><td style="padding:4px 16px 4px 0;color:#666">${esc(name)}</td><td style="font-family:monospace">${esc(wert)}</td></tr>`;
}

async function anzeigen(): Promise<void> {
  const kopf = '<h2 style="margin:0 0 8px">LATAIF — Filialansicht (nur lesen)</h2>'
    + '<p style="margin:0 0 16px;color:#666">Stufe 0: getrennter Startmodus. Es werden keine Daten geladen.</p>';
  try {
    const s = await invoke<FilialansichtStatus>('filialansicht_status');
    root.innerHTML = kopf + '<table data-filialansicht-status>'
      + zeile('Modus', s.mode) + zeile('Kennung', s.identifier) + zeile('Prozess', String(s.pid))
      + zeile('AppData', s.appDataDir) + zeile('LocalAppData', s.appLocalDataDir)
      + zeile('WebView-Profil', s.webviewDataDir) + zeile('Instanzsperre', s.instanceLock) + '</table>';
  } catch (e) {
    root.innerHTML = kopf + `<p data-filialansicht-fehler style="color:#b00">${String(e)}</p>`;
  }
}

void anzeigen();
