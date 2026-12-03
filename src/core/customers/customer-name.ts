/**
 * Anzeigename eines Kunden — EINE Regel für alle Anzeigen.
 *
 * Der Nachname ist optional (seit 03.12.2026). Ein Kunde ohne Nachnamen darf nirgends als
 * „Ahmed undefined", „Ahmed " oder „Ahmed  — Firma" erscheinen. Darum: beide Teile trimmen,
 * leere weglassen, mit genau einem Leerzeichen verbinden. Ohne Namen bleibt der Text leer —
 * den Ersatz („—", Firma, „(unnamed)") wählt jede Anzeige wie bisher selbst.
 */
export function customerFullName(
  c: { firstName?: string | null; lastName?: string | null } | null | undefined,
): string {
  if (!c) return '';
  return [c.firstName, c.lastName]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .join(' ');
}
