// Correct VAT (Owner 10.12.2026) — „Create Invoice" aus einem Approval-Transfer verlangt die Steuerart je Zeile
// ausdrücklich (keine Übernahme vom Artikel). Ältere Nachbartests prüfen andere Dinge (Fassung, Rollback, Kette,
// Agentenanteil) und wandelten bisher ohne Wahl um; dieser Helfer gibt ihnen die Steuerart, die der Artikel trägt —
// also genau das, was früher still übernommen wurde. Die Pflicht selbst prüft test/correct-vat/.
type Ex = { exec(sql: string, p?: unknown[]): { values: unknown[][] }[] };
const SQL = 'SELECT p.tax_scheme FROM agent_transfers t JOIN products p ON p.id = t.product_id WHERE t.id = ?';
// Über den Aliasnamen: die Testläufe lenken ihn per Lade-Haken auf ihre Test-Datenbank (test/sync/_db-shim.ts).
const { getDatabase } = await import('@/core/db/database' as string) as { getDatabase(): unknown };

export function artikelSteuer(transferId: string, db?: unknown): 'ZERO' | 'MARGIN' | 'VAT_10' {
  const d = (db ?? getDatabase()) as Ex;
  const s = String(d.exec(SQL, [transferId])[0]?.values?.[0]?.[0] ?? '');
  return s === 'ZERO' || s === 'VAT_10' ? s : 'MARGIN';
}
const steuern = (ids: string[], db?: unknown) => Object.fromEntries(ids.map((id) => [id, artikelSteuer(id, db)]));

type F = (...a: never[]) => unknown;
/** lifecycle-commands: Fernrumpf ohne Steuerart → mit der Steuerart des Artikels (eine mitgegebene bleibt). */
export function fernMitArtikelSteuer<L extends Record<string, unknown>>(life: L): L {
  const one = life.runConvertTransfer as F, many = life.runConvertTransfers as F;
  return {
    ...life,
    runConvertTransfer: (d: { db?: unknown }, id: unknown, b: Record<string, unknown>) => (one as (...a: unknown[]) => unknown)(d, id,
      b && typeof b === 'object' && !('taxScheme' in b) && typeof b.transferId === 'string'
        ? { ...b, taxScheme: (() => { try { return artikelSteuer(b.transferId as string, d?.db); } catch { return 'MARGIN'; } })() } : b),
    runConvertTransfers: (d: { db?: unknown }, id: unknown, b: Record<string, unknown>) => (many as (...a: unknown[]) => unknown)(d, id,
      b && typeof b === 'object' && !('taxSchemes' in b) && Array.isArray(b.transfers)
        ? { ...b, taxSchemes: (() => { try { return steuern((b.transfers as { id: string }[]).map((t) => t?.id).filter((x) => typeof x === 'string'), d?.db); } catch { return {}; } })() } : b),
  } as L;
}
/** transfer-house: die alten Aufrufe (ohne Steuerart) mit der Steuerart des Artikels. */
export function hausMitArtikelSteuer<H extends Record<string, unknown>>(house: H): H {
  const h = house as unknown as Record<string, (...a: unknown[]) => unknown>;
  return {
    ...house,
    convertTransferOnPrimary: (tid: string, billTo: unknown, ...rest: unknown[]) => h.convertTransferOnPrimary(tid, billTo, artikelSteuer(tid), ...rest),
    convertTransfersOnPrimary: (ids: string[], billTo: unknown) => h.convertTransfersOnPrimary(ids, billTo, steuern(ids)),
    convertTransferInHouse: (tid: string, billTo: unknown, branchId: string, ...rest: unknown[]) => h.convertTransferInHouse(tid, billTo, branchId, artikelSteuer(tid), ...rest),
    convertTransfersInHouse: (ids: string[], billTo: unknown, branchId: string) => h.convertTransfersInHouse(ids, billTo, branchId, steuern(ids)),
  } as unknown as H;
}
