// B2.2 §6 — READ-ONLY-Audit auf einer isolierten KOPIE der Produktionsdaten. Repariert nichts, schreibt nichts.
// Run: node scripts/maint/b2-prod-integritaet-audit.mjs <kopie/lataif.db> <kopie/lataif_sync_server.db>
// Weigert sich, auf dem Produktionsordner zu laufen.
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';

const [bizArg, srvArg] = process.argv.slice(2);
if (!bizArg || !srvArg) { console.error('Aufruf: node b2-prod-integritaet-audit.mjs <lataif.db-Kopie> <server-Kopie>'); process.exit(2); }
for (const p of [bizArg, srvArg]) if (/[\\/]LATAIF[\\/]Data[\\/]/i.test(resolve(p))) { console.error('VERWEIGERT: nur auf Kopien'); process.exit(2); }
const biz = new DatabaseSync(bizArg, { readOnly: true });
const srv = new DatabaseSync(srvArg, { readOnly: true });
const all = (db, sql, ...p) => db.prepare(sql).all(...p);
const one = (db, sql, ...p) => db.prepare(sql).get(...p);
const r3 = (x) => Math.round(Number(x || 0) * 1000) / 1000;
const out = { bestaetigt: [], verdacht: [], nichtRekonstruierbar: [], info: [] };
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

// ── 1) Fassungsrückgänge in der Historie (lokaler Changelog und Server-Log) ─────────────────────────────────────
// Ein Rückgang der `revision` in aufeinanderfolgenden Schnappschüssen DESSELBEN Datensatzes heißt: ein getrackter
// Schreibvorgang hat einen zurückgesetzten Stand eingefangen (S1b). Ohne Rückgang ist nichts bewiesen (ein
// zurückgesetzter Stand, der nie getrackt wurde, hinterlässt keine Spur) → nicht rekonstruierbar.
function rueckgaenge(db, quelle) {
  const funde = [];
  const prev = new Map();
  let zeilen = 0;
  for (const r of db.prepare(`SELECT id, table_name, record_id, action, data FROM sync_changelog ORDER BY id`).iterate()) {
    zeilen++;
    if (r.action === 'delete') { prev.delete(r.table_name + '|' + r.record_id); continue; }
    const d = parse(r.data); if (!d || d.revision === undefined || d.revision === null) continue;
    const k = r.table_name + '|' + r.record_id;
    const p = prev.get(k);
    if (p && Number(d.revision) < Number(p.rev)) funde.push({ quelle, table: r.table_name, record: r.record_id, von: p.rev, auf: Number(d.revision), idVor: p.id, id: r.id, updVor: p.upd, upd: d.updated_at ?? null });
    prev.set(k, { rev: Number(d.revision), id: r.id, upd: d.updated_at ?? null });
  }
  return { funde, zeilen };
}
const lokal = rueckgaenge(biz, 'Primary-Changelog');
const server = rueckgaenge(srv, 'Server-Log');
const lokalSpanne = one(biz, `SELECT MIN(id) a, MAX(id) b, MIN(created_at) c, MAX(created_at) d, SUM(synced=0) u, SUM(synced=2) z FROM sync_changelog`);
const srvSpanne = one(srv, `SELECT MIN(id) a, MAX(id) b, MIN(created_at) c, MAX(created_at) d FROM sync_changelog`);
out.info.push(`Primary-Changelog: ${lokal.zeilen} Zeilen, id ${lokalSpanne.a}…${lokalSpanne.b}, ${lokalSpanne.c} … ${lokalSpanne.d}, ungesendet ${lokalSpanne.u}, zu groß ${lokalSpanne.z}`);
out.info.push(`Server-Log: ${server.zeilen} Zeilen, id ${srvSpanne.a}…${srvSpanne.b}, ${srvSpanne.c} … ${srvSpanne.d}`);
const absender = all(srv, `SELECT COALESCE(user_id,'(leer)') u, COUNT(*) n, MIN(created_at) a, MAX(created_at) b FROM sync_changelog GROUP BY 1 ORDER BY n DESC`);
out.info.push('Server-Log nach Absender: ' + absender.map((x) => `${x.u}=${x.n} (${String(x.a).slice(0, 10)}…${String(x.b).slice(0, 10)})`).join('; '));
const srvProto = one(srv, `SELECT SUM(operation_id IS NOT NULL) o, SUM(record_revision IS NOT NULL) r, SUM(protocol_version IS NOT NULL) p FROM sync_changelog`);
out.info.push(`Server-Log Protokollspalten befüllt: operation_id ${srvProto.o}, record_revision ${srvProto.r}, protocol_version ${srvProto.p}`);
for (const f of [...lokal.funde, ...server.funde]) {
  // Bestätigt nur, wenn der Rückgang auf einen früheren Schnappschuss desselben Datensatzes zurückfällt (Echo-Muster).
  out.verdacht.push(f);
}
// Wiedergefundene Echo-Muster: der Schnappschuss NACH dem Rückgang ist inhaltlich (ohne updated_at) einem früheren gleich?
function echoMuster(db, f) {
  const fr = all(db, `SELECT id, data FROM sync_changelog WHERE table_name = ? AND record_id = ? AND id < ? ORDER BY id`, f.table, f.record, f.id);
  const jetzt = parse(one(db, `SELECT data FROM sync_changelog WHERE id = ?`, f.id)?.data);
  if (!jetzt) return false;
  return fr.some((r) => { const d = parse(r.data); return d && Number(d.revision) === Number(jetzt.revision); });
}
const klassifiziert = out.verdacht.map((f) => ({ ...f, fruehererStandWiederholt: echoMuster(f.quelle === 'Server-Log' ? srv : biz, f) }));
out.verdacht = klassifiziert;

// ── 2) Rechnungen und Zahlungen gegen Buchhaltung ───────────────────────────────────────────────────────────────
const cols = (t) => new Set(all(biz, `PRAGMA table_info(${t})`).map((c) => c.name));
const invCols = cols('invoices'), payCols = cols('payments');
const paidCol = invCols.has('paid_amount') ? 'paid_amount' : null;
if (paidCol) {
  const delFilter = payCols.has('deleted_at') ? 'AND p.deleted_at IS NULL' : '';
  const rows = all(biz, `SELECT i.id, i.invoice_number nr, i.status, i.${paidCol} paid, i.gross_amount gross,
      (SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.invoice_id = i.id ${delFilter}) zahlungen
    FROM invoices i`);
  const abw = rows.filter((r) => Math.abs(r3(r.paid) - r3(r.zahlungen)) > 0.005);
  out.info.push(`Rechnungen: ${rows.length}; paid_amount ≠ Summe Zahlungen bei ${abw.length}`);
  for (const r of abw) out.verdacht.push({ quelle: 'Rechnung/Zahlung', table: 'invoices', record: r.id, text: `${r.nr} ${r.status}: paid_amount ${r3(r.paid)} vs. Zahlungen ${r3(r.zahlungen)} (brutto ${r3(r.gross)})` });
}
// Kunden-Forderungen: Hauptbuch-Saldo ACCOUNTS_RECEIVABLE je Rechnung (source) gegen offen = brutto − bezahlt.
const leCols = cols('ledger_entries');
const ledgerGes = one(biz, `SELECT ROUND(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE 0 END),3) s, ROUND(SUM(CASE WHEN direction='CREDIT' THEN amount ELSE 0 END),3) h, COUNT(*) n FROM ledger_entries`);
out.info.push(`Hauptbuch: ${ledgerGes.n} Buchungen, Soll ${ledgerGes.s} / Haben ${ledgerGes.h} (Differenz ${r3(ledgerGes.s - ledgerGes.h)})`);
if (Math.abs(r3(ledgerGes.s - ledgerGes.h)) > 0.005) out.bestaetigt.push({ quelle: 'Hauptbuch', text: `Soll ≠ Haben um ${r3(ledgerGes.s - ledgerGes.h)}` });
if (leCols.has('journal_id') || leCols.has('entry_group_id') || leCols.has('transaction_id')) {
  const g = leCols.has('journal_id') ? 'journal_id' : leCols.has('entry_group_id') ? 'entry_group_id' : 'transaction_id';
  const unbal = all(biz, `SELECT ${g} g, ROUND(SUM(CASE WHEN direction='DEBIT' THEN amount ELSE -amount END),3) d, COUNT(*) n FROM ledger_entries GROUP BY ${g} HAVING ABS(d) > 0.005`);
  out.info.push(`Buchungssätze (${g}) unausgeglichen: ${unbal.length}`);
  for (const u of unbal.slice(0, 50)) out.verdacht.push({ quelle: 'Hauptbuch', text: `${g} ${u.g}: Saldo ${u.d} über ${u.n} Zeilen` });
}
const arAbw = paidCol ? all(biz, `SELECT i.id, i.invoice_number nr, i.status, i.gross_amount gross, i.${paidCol} paid,
     (SELECT ROUND(COALESCE(SUM(CASE WHEN l.direction='DEBIT' THEN l.amount ELSE -l.amount END),0),3) FROM ledger_entries l
       WHERE l.account = 'ACCOUNTS_RECEIVABLE' AND l.source_id = i.id) ar
   FROM invoices i WHERE i.status NOT IN ('DRAFT','draft','CANCELLED','cancelled')`) : [];
const arBad = arAbw.filter((r) => r.ar !== null && Math.abs(r3(r.ar) - r3(Number(r.gross) - Number(r.paid))) > 0.005);
out.info.push(`Forderungssaldo je Rechnung (nur Buchungen mit source_id = Rechnung) ≠ brutto − bezahlt: ${arBad.length} von ${arAbw.length} (Zahlungsbuchungen tragen ggf. die Zahlung als Quelle → nur Hinweis)`);

// ── 3) Bestand gegen Lots ──────────────────────────────────────────────────────────────────────────────────────
const lotCols = cols('stock_lots');
const lotStatus = lotCols.has('status') ? "AND l.status NOT IN ('CANCELLED')" : '';
const best = all(biz, `SELECT p.id, p.sku, p.quantity q, p.stock_status st,
    (SELECT COUNT(*) FROM stock_lots l WHERE l.product_id = p.id) lots,
    (SELECT COALESCE(SUM(l.qty_remaining),0) FROM stock_lots l WHERE l.product_id = p.id ${lotStatus}) rest
  FROM products p`);
const mitLots = best.filter((r) => r.lots > 0);
const bestAbw = mitLots.filter((r) => Math.abs(Number(r.q) - Number(r.rest)) > 0.0005);
out.info.push(`Artikel: ${best.length}, davon mit Lots ${mitLots.length}; Menge ≠ Lot-Rest bei ${bestAbw.length}`);
for (const r of bestAbw) out.verdacht.push({ quelle: 'Bestand/Lots', table: 'products', record: r.id, text: `${r.sku}: quantity ${r.q} vs. Lot-Rest ${r.rest} (${r.st}, ${r.lots} Lots)` });
const negLots = all(biz, `SELECT id, product_id, qty_total, qty_remaining FROM stock_lots WHERE qty_remaining < 0 OR qty_remaining > qty_total`);
for (const l of negLots) out.bestaetigt.push({ quelle: 'Lots', text: `Lot ${l.id}: Rest ${l.qty_remaining} außerhalb 0…${l.qty_total}` });
const hasBulk = all(biz, `SELECT name FROM sqlite_master WHERE type='table' AND name='bulk_lot_movements'`).length > 0;
if (hasBulk) {
  const bc = cols('bulk_lot_movements');
  if (bc.has('lot_id') && bc.has('qty')) {
    const mv = all(biz, `SELECT l.id, l.qty_total, l.qty_remaining, (SELECT COALESCE(SUM(m.qty),0) FROM bulk_lot_movements m WHERE m.lot_id = l.id) s FROM stock_lots l WHERE EXISTS (SELECT 1 FROM bulk_lot_movements m WHERE m.lot_id = l.id)`);
    out.info.push(`Lots mit Lagerbewegungen: ${mv.length}`);
  } else out.info.push(`bulk_lot_movements Spalten: ${[...bc].join(',')}`);
}

// ── 4) Primary gegen Server (fachlich vergleichbar: jüngster Server-Schnappschuss je Datensatz) ──────────────────
const schema = new Set(all(biz, `SELECT name FROM sqlite_master WHERE type='table'`).map((r) => r.name));
const letzte = new Map();
for (const r of srv.prepare(`SELECT id, table_name, record_id, action, data FROM sync_changelog ORDER BY id`).iterate()) letzte.set(r.table_name + '|' + r.record_id, r);
let verglichen = 0; const abwT = new Map(); const abwBeispiele = [];
const SKIP = new Set(['image_embedding', 'images', 'image_description']);
for (const [k, r] of letzte) {
  const [t, id] = k.split('|');
  if (!schema.has(t)) continue;
  const row = one(biz, `SELECT * FROM ${t} WHERE id = ?`, id);
  verglichen++;
  if (r.action === 'delete') { if (row) { abwT.set(t, (abwT.get(t) || 0) + 1); abwBeispiele.push(`${t}/${id}: Server gelöscht, Primary vorhanden`); } continue; }
  const d = parse(r.data);
  if (!row) { abwT.set(t, (abwT.get(t) || 0) + 1); abwBeispiele.push(`${t}/${id}: Server vorhanden, Primary fehlt`); continue; }
  if (!d) continue;
  const felder = Object.keys(d).filter((f) => !SKIP.has(f) && f in row);
  const diff = felder.filter((f) => String(d[f] ?? '') !== String(row[f] ?? ''));
  if (diff.length) { abwT.set(t, (abwT.get(t) || 0) + 1); if (abwBeispiele.length < 40) abwBeispiele.push(`${t}/${id}: ${diff.slice(0, 4).join(',')}${t !== 'products' && d.revision !== undefined ? ` (rev Server ${d.revision} / Primary ${row.revision})` : ''}`); }
}
out.info.push(`Primary↔Server: ${verglichen} Datensätze mit jüngstem Server-Schnappschuss verglichen; abweichend je Tabelle: ${[...abwT].map(([t, n]) => `${t}=${n}`).join(', ') || 'keine'}`);

console.log(JSON.stringify({ ...out, primaryServerBeispiele: abwBeispiele }, null, 1));
