// MULTI-BRANCH READ-ONLY — Schema-Kompatibilität eines Filialabzugs (Final Acceptance, Owner 13.12.2026).
//
// Eine Versionsnummer allein sperrt nicht (abweichende App-Versionen sind normal). Dass sich eine SQLite-Datei öffnen
// lässt, beweist aber auch nichts: Der Ladeweg legt mit `SCHEMA` fehlende Tabellen leer an, eine fremde oder
// unpassende Datei sähe danach vollständig aus. Deshalb drei Prüfungen, alle gegen das Schema, das DIESE App selbst
// anlegt (Referenz = frische Datenbank aus SCHEMA + denselben Migrationen):
//   1. Herkunft — die Kerntabellen einer LATAIF-Datenbank stehen schon in der ORIGINALEN Datei (vor SCHEMA).
//   2. Abzug einer NEUEREN App — alles, was diese App kennt, steht schon im Original. Neuere Versionen fügen nur
//      hinzu; fehlt etwas, wurde es umbenannt oder entfernt → die Daten würden hier leer oder falsch gelesen.
//   3. Abzug einer gleichen oder ÄLTEREN App — nach den Migrationen (im Speicher) ist jede Tabelle und Spalte der
//      Referenz da. Was eine Migration nicht nachziehen kann (z. B. umbenannte Grundspalte), lehnt ab.
// Zusätzliche Tabellen oder Spalten (neuere App) sind kompatibel. Reine Funktionen, ohne Datenbankzugriff außer `exec`.

export type SchemaBild = Map<string, Set<string>>;

export const E_SCHEMA_INKOMPATIBEL = 'FILIALANSICHT_SCHEMA_INKOMPATIBEL';

/** Tabellen, die jede LATAIF-Datenbank seit der ersten Version trägt (aus `schema.sql`). */
export const KERN_TABELLEN = ['branches', 'users', 'categories', 'products', 'customers', 'invoices', 'invoice_lines'] as const;

interface ExecDb { exec(sql: string): Array<{ columns: string[]; values: unknown[][] }> }

/** Tabellen und ihre Spalten (ohne SQLite-interne Tabellen). */
export function schemaVon(d: ExecDb): SchemaBild {
  const bild: SchemaBild = new Map();
  const tabellen = d.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")[0]?.values ?? [];
  for (const [n] of tabellen) {
    const name = String(n);
    const spalten = d.exec(`PRAGMA table_info("${name.replace(/"/g, '""')}")`)[0]?.values ?? [];
    bild.set(name, new Set(spalten.map((s) => String(s[1]))));
  }
  return bild;
}

/** Was aus `soll` in `ist` fehlt, als „tabelle“ oder „tabelle.spalte“. */
export function fehltIn(ist: SchemaBild, soll: SchemaBild): string[] {
  const fehlt: string[] = [];
  for (const [t, spalten] of soll) {
    const da = ist.get(t);
    if (!da) { fehlt.push(t); continue; }
    for (const s of spalten) if (!da.has(s)) fehlt.push(`${t}.${s}`);
  }
  return fehlt;
}

/** Version `a` neuer als `b`? (x.y.z) — nur für die Richtung der Prüfung, nie als Sperre. */
export function versionNeuer(a: string, b: string): boolean {
  const p = (s: string) => String(s || '').split('.').map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

export type Kompat = { ok: true } | { ok: false; grund: 'KEINE_LATAIF_DATENBANK' | 'NEUERE_VERSION_ENTFERNT' | 'NICHT_MIGRIERBAR'; fehlt: string[] };

/**
 * Entscheidet die Kompatibilität. `original` = Schema der Datei, wie sie kam (vor SCHEMA/Migrationen); `migriert` = nach
 * SCHEMA und Migrationen im Speicher; `referenz` = was diese App selbst anlegt; `abzugNeuer` = der Abzug stammt von einer
 * neueren App-Version als dieser.
 */
export function pruefeSchema(original: SchemaBild, migriert: SchemaBild, referenz: SchemaBild, abzugNeuer: boolean): Kompat {
  const kern = KERN_TABELLEN.filter((t) => !original.has(t));
  if (kern.length) return { ok: false, grund: 'KEINE_LATAIF_DATENBANK', fehlt: kern };
  if (abzugNeuer) {
    const f = fehltIn(original, referenz);
    if (f.length) return { ok: false, grund: 'NEUERE_VERSION_ENTFERNT', fehlt: f };
  }
  const f = fehltIn(migriert, referenz);
  if (f.length) return { ok: false, grund: 'NICHT_MIGRIERBAR', fehlt: f };
  return { ok: true };
}

export function kompatFehler(k: Exclude<Kompat, { ok: true }>): Error {
  const liste = k.fehlt.slice(0, 8).join(', ') + (k.fehlt.length > 8 ? ` (+${k.fehlt.length - 8})` : '');
  return new Error(`${E_SCHEMA_INKOMPATIBEL}: ${k.grund} — ${liste}`);
}
