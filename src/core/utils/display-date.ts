// Nur Anzeige: Kalendertage als DD/MM/YYYY. Gespeichert, verglichen und verschickt wird weiter JJJJ-MM-TT.

/** `2026-12-17` (auch mit Uhrzeit dahinter) → `17/12/2026`; leer oder fremdes Format bleibt, wie es ist. */
export function displayDay(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso ?? '');
}

/** Dasselbe für Kalendertage mitten in einem Satz (Fehlertexte des Hauses). Belegnummern bleiben unberührt. */
export function displayDaysIn(text: string): string {
  return text.replace(/(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?![\d-])/g, '$3/$2/$1').replaceAll('YYYY-MM-DD', 'DD/MM/YYYY');
}
