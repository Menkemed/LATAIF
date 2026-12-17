// PARTNER-SALDO-TEXTE (18.12.2026, Owner) — eine Quelle für die Anzeige „wer zahlt wem".
// Nur Anzeigetext: Vorzeichen wie im Partnersystem (+ = LATAIF schuldet dem Partner, − = Partner schuldet LATAIF).
// Keine Abrechnungs- oder Buchungslogik hier.

const EPS = 0.0005;

export const NO_OUTSTANDING = 'No outstanding balance';

/** Wir zahlen den Partner (Saldo > 0). */
export const weNeedToPay = (partnerName: string): string => `We need to pay ${partnerName}`;
/** Der Partner zahlt uns (Saldo < 0). */
export const needsToPayUs = (partnerName: string): string => `${partnerName} needs to pay us`;

/** Saldo in Worten für EINEN Partner, ohne Betrag. */
export function partnerBalanceText(open: number, partnerName: string): string {
  if (Math.abs(open) < EPS) return NO_OUTSTANDING;
  return open > 0 ? weNeedToPay(partnerName) : needsToPayUs(partnerName);
}

/** Saldo über mehrere Partner, ohne Betrag. */
export function partnersBalanceText(open: number): string {
  if (Math.abs(open) < EPS) return NO_OUTSTANDING;
  return open > 0 ? 'We need to pay partners' : 'Partners need to pay us';
}
