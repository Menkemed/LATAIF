// AI-OPT 1d — das lokale KI-Zählwerk anzeigen (Einstellungen → AI). Nur lesen: je Monat und Funktion/Modell
// Aufrufe, durch Wiederverwendung gesparte Aufrufe, Tokens und geschätzte Kosten.
import { useEffect, useState } from 'react';
import { Card } from '@/components/ui/Card';
import { aiUsageRows, estimateUsd, type AiUsageFile } from '@/core/ai/ai-usage-view';

export function AiUsagePanel() {
  const [data, setData] = useState<AiUsageFile | null>(null);
  const [fehler, setFehler] = useState(false);
  useEffect(() => {
    const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
    if (typeof inv !== 'function') return;
    inv('ai_usage_get').then((v) => setData(v as AiUsageFile)).catch(() => setFehler(true));
  }, []);
  const months = Object.keys(data?.months ?? {}).sort().reverse().slice(0, 2);
  return (
    <div style={{ marginTop: 16 }} data-ai-usage>
      <Card>
        <div style={{ padding: 8 }}>
          <h4 style={{ fontSize: 14, fontWeight: 500, color: '#0F0F10', marginBottom: 4 }}>AI usage on this computer</h4>
          <p style={{ fontSize: 12, color: '#6B7280', marginBottom: 12 }}>
            Counted locally per month — no photos, texts or item data are stored.
            <b data-ai-usage-estimate> Costs are estimates</b> from list prices (USD), not your invoice.
            <b data-ai-usage-failed> Failed requests are not counted yet.</b>
          </p>
          {fehler && <p style={{ fontSize: 12, color: '#9B2C2C' }}>The usage could not be read.</p>}
          {!fehler && months.length === 0 && <p style={{ fontSize: 12, color: '#6B7280' }} data-ai-usage-empty>No AI requests counted yet.</p>}
          {months.map((m) => {
            const rows = aiUsageRows(data!, m);
            const total = rows.reduce((s, r) => s + estimateUsd(r), 0);
            return (
              <div key={m} style={{ marginBottom: 12 }} data-ai-usage-month={m}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#0F0F10', marginBottom: 6 }}>{m} · ≈ {total.toFixed(2)} USD</div>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead><tr style={{ color: '#6B7280', textAlign: 'left' }}>
                    <th style={{ padding: '4px 6px' }}>Function</th><th style={{ padding: '4px 6px' }}>Model</th>
                    <th style={{ padding: '4px 6px', textAlign: 'right' }}>Requests</th><th style={{ padding: '4px 6px', textAlign: 'right' }}>Saved by reuse</th>
                    <th style={{ padding: '4px 6px', textAlign: 'right' }}>Tokens in / out</th><th style={{ padding: '4px 6px', textAlign: 'right' }}>≈ USD</th>
                  </tr></thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.feature + r.model} style={{ borderTop: '1px solid #E5E9EE' }} data-ai-usage-row={`${r.feature}|${r.model}`}>
                        <td style={{ padding: '4px 6px' }}>{r.label}</td><td style={{ padding: '4px 6px' }}>{r.model}</td>
                        <td style={{ padding: '4px 6px', textAlign: 'right' }}>{r.calls}</td><td style={{ padding: '4px 6px', textAlign: 'right' }}>{r.reused}</td>
                        <td style={{ padding: '4px 6px', textAlign: 'right' }}>{r.inputTokens.toLocaleString()} / {r.outputTokens.toLocaleString()}</td>
                        <td style={{ padding: '4px 6px', textAlign: 'right' }}>{estimateUsd(r).toFixed(3)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
