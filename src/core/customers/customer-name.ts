/**
 * Anzeigename eines Kunden — EINE Regel für alle Anzeigen.
 *
 * Der Nachname ist optional (seit 03.12.2026). Ein Kunde ohne Nachnamen darf nirgends als
 * „Ahmed undefined", „Ahmed " oder „Ahmed  — Firma" erscheinen. Darum: beide Teile trimmen,
 * leere weglassen, mit genau einem Leerzeichen verbinden. Ohne Namen bleibt der Text leer —
 * den Ersatz („—", Firma, „(unnamed)") wählt jede Anzeige wie bisher selbst.
 */
/**
 * DIE Namensregel eines Kunden — New Client, Edit Client, Schnellanlage, PC2 (`customers.create`/
 * `update`) und die neue Lieferanten-Person im Einkauf prüfen genau hiermit.
 *
 *   • Anlegen: der Vorname ist Pflicht, der Nachname optional.
 *   • Ändern: einen vorhandenen Vornamen darf niemand leeren. Ein ALTKUNDE, der schon ohne Vornamen
 *     gespeichert ist, bleibt so speicherbar (nichts wird ungewollt verändert) — er braucht dann
 *     weiter mindestens einen Namen.
 *
 * Rückgabe: `null` = in Ordnung, sonst die Meldung (englisch, wie die übrige Oberfläche).
 */
export const CUSTOMER_FIRST_NAME_REQUIRED = 'First name is required.';
export const CUSTOMER_NAME_REQUIRED = 'A customer needs at least one name.';
const leer = (v: unknown): boolean => (typeof v === 'string' ? v.trim() : String(v ?? '').trim()) === '';

export function customerCreateNameIssue(input: { firstName?: unknown }): string | null {
  return leer(input.firstName) ? CUSTOMER_FIRST_NAME_REQUIRED : null;
}

export function customerUpdateNameIssue(
  before: { firstName?: unknown; lastName?: unknown },
  patch: { firstName?: unknown; lastName?: unknown },
): string | null {
  const vorherVorname = !leer(before.firstName);
  const first = 'firstName' in patch ? patch.firstName : before.firstName;
  const last = 'lastName' in patch ? patch.lastName : before.lastName;
  if (leer(first)) {
    if (vorherVorname) return CUSTOMER_FIRST_NAME_REQUIRED;
    if (leer(last)) return CUSTOMER_NAME_REQUIRED;
  }
  return null;
}

export function customerFullName(
  c: { firstName?: string | null; lastName?: string | null } | null | undefined,
): string {
  if (!c) return '';
  return [c.firstName, c.lastName]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .join(' ');
}
