// MULTI-BRANCH READ-ONLY — Stufe 4: Erkennung des Nur-Lesen-Modus.
//
// Der Nur-Lesen-Prozess (`lataif.exe --filialansicht <filialId> …`) setzt vor jedem Skript
// `window.__LATAIF_FILIALANSICHT__ = { filialId, name }`. Das Hauptprogramm setzt es nie. Alles, was im
// Nur-Lesen-Modus anders läuft, fragt hier — und nur hier.

export interface FilialansichtZiel {
  readonly filialId: string;
  readonly name: string;
}

export const NUR_LESEN_FEHLER = 'FILIALANSICHT_NUR_LESEN';

export function filialansicht(): FilialansichtZiel | null {
  const v = (globalThis as unknown as { __LATAIF_FILIALANSICHT__?: unknown }).__LATAIF_FILIALANSICHT__;
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return typeof o.filialId === 'string' && typeof o.name === 'string' ? { filialId: o.filialId, name: o.name } : null;
}

export function isFilialansicht(): boolean {
  return filialansicht() !== null;
}

/** Schreibsperre des Nur-Lesen-Modus: jede Datenänderung wirft, ausnahmslos. */
export function nurLesenSperre(): never {
  throw new Error(`${NUR_LESEN_FEHLER}: Read-only branch view — changes are not possible here.`);
}

/** Version `a` neuer als `b`? (x.y.z, fehlende Teile = 0) */
export function versionNeuer(a: string, b: string): boolean {
  const p = (s: string) => s.split('.').map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}
