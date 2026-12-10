// Correct VAT (Owner 10.12.2026) — „Create Invoice" aus einem Approval-Transfer verlangt die Steuerart je Zeile
// (keine Vorauswahl). Ältere Abnahmeläufe prüfen anderes; dieser Helfer wählt in der offenen Maske für jede Zeile die
// Steuerart, die der Artikel in der Datenbank des Primary trägt — also das, was früher still übernommen wurde.
// Die Pflicht selbst (gesperrt ohne Wahl, gewählte Art gilt) prüft test/e2e/correct-vat.e2e.mjs.
import { DatabaseSync } from 'node:sqlite';

const S = (v) => JSON.stringify(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function artikelSteuer(bizDb, tid) {
  let db;
  try {
    db = new DatabaseSync(bizDb, { readOnly: true });
    const r = db.prepare('SELECT p.tax_scheme AS s FROM agent_transfers t JOIN products p ON p.id = t.product_id WHERE t.id = ?').get(tid);
    return r && (r.s === 'ZERO' || r.s === 'VAT_10') ? r.s : 'MARGIN';
  } catch { return 'MARGIN'; } finally { try { db?.close(); } catch { /* zu */ } }
}

/** Jede Zeile der offenen Umwandlungsmaske bekommt die Steuerart ihres Artikels. Antwort: Anzahl gewählter Zeilen. */
export async function steuerWaehlen(c, bizDb) {
  const ids = await c.ev(`return [...new Set([...document.querySelectorAll('[data-testid^="transfer-tax-"]')]
    .map((b) => /^transfer-tax-(.+)-(ZERO|MARGIN|VAT_10)$/.exec(b.getAttribute('data-testid') || ''))
    .filter((m) => m && !m[1].startsWith('all')).map((m) => m[1]))];`);
  for (const id of ids || []) {
    const sc = artikelSteuer(bizDb, id);
    await c.ev(`const b=document.querySelector(${S(`[data-testid="transfer-tax-${id}-${sc}"]`)}); if (b && b.getAttribute('aria-pressed')!=='true') b.click(); return 1;`);
  }
  await sleep(300);
  return (ids || []).length;
}
