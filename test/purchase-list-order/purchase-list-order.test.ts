// PURCHASE-LIST-ORDER (Owner 17.12.2026) — Einkaufsliste nach Einkaufsdatum, neueste zuerst; gleicher Tag eindeutig;
// Anlage-/Änderungs-/Zahlungsdatum und Status ändern die Reihenfolge nicht; auf- und absteigend.
// Run: npx tsx test/purchase-list-order/purchase-list-order.test.ts
import { readFileSync } from 'node:fs';
import { sortPurchasesByDate, purchaseDayKey } from '../../src/core/purchases/purchase-list-order.ts';

let pass = 0; const fail: string[] = [];
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail.push(m); console.log('  x ' + m); } };
type P = { id: string; purchaseNumber: string; purchaseDate?: string; createdAt: string; updatedAt?: string; status?: string; paidAmount?: number };
// Ladereihenfolge des Stores = created_at DESC (die alte Anzeige): PUR-60 nachträglich erfasst, Einkauf aber am 01.12.
const store: P[] = [
  { id: 'e', purchaseNumber: 'PUR-2026-000060', purchaseDate: '2026-12-01', createdAt: '2026-12-17T09:00:00Z' },
  { id: 'd', purchaseNumber: 'PUR-2026-000059', purchaseDate: '2026-12-15', createdAt: '2026-12-15T12:00:00Z' },
  { id: 'c', purchaseNumber: 'PUR-2026-000058', purchaseDate: '2026-12-15', createdAt: '2026-12-15T08:00:00Z' },
  { id: 'b', purchaseNumber: 'PUR-2026-000057', purchaseDate: '2026-12-10', createdAt: '2026-12-10T10:00:00Z' },
  { id: 'a', purchaseNumber: 'PUR-2026-000009', purchaseDate: '2026-12-10', createdAt: '2026-12-10T09:00:00Z' },
];
const ids = (r: P[]) => r.map((x) => x.id).join('');
const desc = sortPurchasesByDate(store);
ok(ids(desc) === 'dcbae', `absteigend: 15.12. (59, 58), 10.12. (57, 9), 01.12. — nicht nach Anlage (${ids(desc)})`);
ok(ids(sortPurchasesByDate(store, 'asc')) === 'eabcd', `aufsteigend: genau umgekehrt (${ids(sortPurchasesByDate(store, 'asc'))})`);
ok(ids(sortPurchasesByDate([...store].reverse())) === ids(desc) && ids(sortPurchasesByDate([store[2], store[4], store[0], store[1], store[3]])) === ids(desc),
  'eindeutig: unabhängig von der Ladereihenfolge (Primary/PC2)');
// Zahlung, Bearbeitung ohne Datumsänderung, Statuswechsel: andere created/updated/paid-Werte → dieselbe Reihenfolge.
const geaendert = store.map((p) => (p.id === 'a' ? { ...p, updatedAt: '2026-12-17T10:00:00Z', status: 'PAID', paidAmount: 500, createdAt: '2026-12-17T10:00:00Z' } : p));
ok(ids(sortPurchasesByDate(geaendert)) === ids(desc), 'Zahlung/Bearbeitung/Status ändern die Reihenfolge nicht');
// Datum geändert → neue Stelle.
ok(ids(sortPurchasesByDate(store.map((p) => (p.id === 'e' ? { ...p, purchaseDate: '2026-12-16' } : p)))) === 'edcba'.replace('dcba', 'dcba') && sortPurchasesByDate(store.map((p) => (p.id === 'e' ? { ...p, purchaseDate: '2026-12-16' } : p)))[0].id === 'e',
  'Einkaufsdatum geändert → Einkauf rückt an seine neue Stelle');
ok(purchaseDayKey({ id: 'x', createdAt: '2026-11-05T22:00:00Z' }) === '2026-11-05' && purchaseDayKey({ id: 'x', purchaseDate: '2026-11-01', createdAt: '2026-11-05T22:00:00Z' }) === '2026-11-01',
  'Tag = Einkaufsdatum; nur ohne Einkaufsdatum der Anlagetag');
// Verdrahtung der Liste
const list = readFileSync('src/pages/purchases/PurchaseList.tsx', 'utf8');
ok(/import \{ sortPurchasesByDate \} from '@\/core\/purchases\/purchase-list-order';/.test(list)
  && /const byDate = sortPurchasesByDate\(r, 'desc'\);/.test(list)
  && /if \(sort\.key === 'date'\) return sortPurchasesByDate\(r, sort\.dir === 'asc' \? 'asc' : 'desc'\);/.test(list)
  && /return sortRows\(byDate, sort, \{/.test(list) && !/date: \(p\) => p\.purchaseDate \|\| p\.createdAt/.test(list),
  'Liste: Grundordnung + Datumsspalte aus der gemeinsamen Regel');
console.log(fail.length ? `FAIL — purchase-list-order: ${pass} passed, ${fail.length} failed` : `PASS — purchase-list-order: ${pass} passed, 0 failed`);
process.exit(fail.length ? 1 : 0);
