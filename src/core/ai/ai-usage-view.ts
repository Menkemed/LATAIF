// AI-OPT 1d — Auswertung des lokalen KI-Zählwerks (`ai-usage.json`, geschrieben vom Rust-Kern). Rein, prüfbar.

export interface AiUsageEntry { calls?: number; reused?: number; input_tokens?: number; output_tokens?: number }
export interface AiUsageFile { version?: number; months?: Record<string, Record<string, AiUsageEntry>> }
export interface AiUsageRow { feature: string; model: string; label: string; calls: number; reused: number; inputTokens: number; outputTokens: number }

/** Listenpreise in USD je 1 Mio. Tokens (Eingabe, Ausgabe) — eine SCHÄTZUNG; bei Preisänderung hier anpassen. */
export const AI_PRICES_USD_PER_MTOK: Record<string, [number, number]> = {
  'gpt-4o': [2.5, 10],
  'gpt-4o-mini': [0.15, 0.6],
  'text-embedding-3-small': [0.02, 0],
};

const LABELS: Record<string, string> = {
  identify: 'AI Identify (this computer)',
  identify_remote: 'AI Identify (second computer / phone)',
  recognize: 'Photo recognition',
  photo_description: 'Photo description (duplicate check)',
  photo_embedding: 'Photo embedding (duplicate check)',
  duplicate_pairwise: 'Duplicate scan — photo comparison',
  photo_search_description: 'Search by Photo — photo description', photo_search_embedding: 'Search by Photo — embedding',
  offer_text: 'Offer text', price_suggest: 'Price suggestion', report_summary: 'Report summary',
  insight_alerts: 'Insight alerts', message: 'Customer message', assistant: 'Assistant', text: 'Other text',
};

export function aiUsageRows(file: AiUsageFile, month: string): AiUsageRow[] {
  const m = file.months?.[month] ?? {};
  return Object.entries(m).map(([key, e]) => {
    const [feature, model] = key.split('|');
    return {
      feature, model: model ?? '', label: LABELS[feature] ?? feature,
      calls: Number(e.calls) || 0, reused: Number(e.reused) || 0,
      inputTokens: Number(e.input_tokens) || 0, outputTokens: Number(e.output_tokens) || 0,
    };
  }).sort((a, b) => a.label.localeCompare(b.label));
}

/** Geschätzte Kosten einer Zeile in USD (unbekanntes Modell: 0). */
export function estimateUsd(r: Pick<AiUsageRow, 'model' | 'inputTokens' | 'outputTokens'>): number {
  const p = AI_PRICES_USD_PER_MTOK[r.model];
  if (!p) return 0;
  return (r.inputTokens * p[0] + r.outputTokens * p[1]) / 1_000_000;
}
