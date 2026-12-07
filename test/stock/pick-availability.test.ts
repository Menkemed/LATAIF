// Artikelauswahl — die gemeinsame Rechengrundlage (`pick-availability`): Rest je Artikel, Sichtbarkeit je Zeile,
// Losverteilung ohne Griff auf ein ausgeschöpftes Los, Rest je Los. Rein, keine Datenbank.
// Run: node test/stock/pick-availability.test.ts
import { assignLots, inOtherLine, lotRestFor, pickableFor, remainingFor, usedByProduct, type PickLine } from '../../src/core/stock/pick-availability.ts';

let pass = 0;
const fail: string[] = [];
const ok = (c: unknown, m: string) => { if (c) pass++; else fail.push(m); };

// Einzelstück: in Zeile 0 gewählt → in Zeile 1 nicht mehr wählbar, in Zeile 0 bleibt es.
{
  const L: PickLine[] = [{ productId: 'A', qty: 1 }, { productId: '', qty: 1 }];
  ok(!pickableFor(1, 'A', L, 1), 'Einzelstück in anderer Zeile ausgeblendet');
  ok(pickableFor(1, 'A', L, 0), 'eigene Zeile behält ihr Einzelstück');
  ok(pickableFor(1, 'B', L, 1), 'fremder Artikel bleibt');
}
// Mehrere Stück: 3 da, Zeile 0 nimmt 2 → Rest 1, wählbar; nimmt 3 → ausgeblendet.
{
  const L: PickLine[] = [{ productId: 'A', qty: 2 }, { productId: '', qty: 1 }];
  ok(remainingFor(3, 'A', L, 1) === 1 && pickableFor(3, 'A', L, 1), 'Rest 1 von 3, wählbar');
  L[0] = { productId: 'A', qty: 3 };
  ok(remainingFor(3, 'A', L, 1) === 0 && !pickableFor(3, 'A', L, 1), 'alle 3 belegt → ausgeblendet');
  // Menge reduziert / Zeile entfernt → wieder verfügbar
  L[0] = { productId: 'A', qty: 1 };
  ok(remainingFor(3, 'A', L, 1) === 2, 'nach Reduzieren wieder 2 frei');
  ok(pickableFor(1, 'A', [{ productId: '', qty: 1 }], 0), 'nach Entfernen wieder wählbar');
}
// Edit: gespeicherte Zeile braucht 0 neue Stücke → belegt nichts.
{
  const L: PickLine[] = [{ productId: 'A', qty: 0, lotId: 'l1' }, { productId: '', qty: 1 }];
  ok(remainingFor(2, 'A', L, 1) === 2 && usedByProduct(L, 1).get('A') === 0, 'Edit: gebuchte Stücke zählen nicht doppelt');
}
// Order-Regel (ohne Bestandsgrenze): ein Artikel nur in einer Zeile, alle anderen bleiben wählbar.
{
  const L: PickLine[] = [{ productId: 'A', qty: 5 }, { productId: '', qty: 1 }];
  ok(inOtherLine('A', L, 1) && !inOtherLine('A', L, 0), 'Order: Artikel nur in einer Zeile, eigene Zeile behält ihn');
  ok(!inOtherLine('B', L, 1), 'Order: ein Artikel ohne Zeile bleibt wählbar (auch ohne Bestand)');
}
// Lose: zwei Einkäufe mit je 1 Stück → zwei Zeilen bekommen zwei verschiedene Lose (kein ausgeschöpftes Los).
{
  const lots = { A: [{ id: 'l1', qtyRemaining: 1 }, { id: 'l2', qtyRemaining: 1 }] } as Record<string, { id: string; qtyRemaining: number }[]>;
  const L: PickLine[] = [{ productId: 'A', qty: 1 }, { productId: 'A', qty: 1 }];
  const a = assignLots(L, (p) => lots[p] ?? []);
  ok(a[0] === 'l1' && a[1] === 'l2', `zwei Zeilen → zwei Lose (${a.join(',')})`);
  const rest = lotRestFor(lots.A, a, L, 1);
  ok(rest.get('l1') === 0 && rest.get('l2') === 1, 'Rest je Los aus Sicht der Zeile 1');
  // Ausdrückliche Wahl einer späteren Zeile hat Vorrang vor einer früheren Automatik.
  const b = assignLots([{ productId: 'A', qty: 1 }, { productId: 'A', qty: 1, lotId: 'l1' }], (p) => lots[p] ?? []);
  ok(b[0] === 'l2' && b[1] === 'l1', `ausdrückliche Wahl hat Vorrang (${b.join(',')})`);
  // Menge 2 auf ein Los mit 1 → das nächste, das reicht; reicht keines, das erste mit Rest.
  const c = assignLots([{ productId: 'A', qty: 2 }], (p) => lots[p] ?? []);
  ok(c[0] === 'l1', 'keins reicht → erstes mit Rest (Speichern prüft hart)');
  const d = assignLots([{ productId: 'A', qty: 2 }], () => [{ id: 'x', qtyRemaining: 1 }, { id: 'y', qtyRemaining: 3 }]);
  ok(d[0] === 'y', 'Menge 2 → das Los, das reicht');
  ok(assignLots([{ productId: 'A', qty: 1 }], () => [])[0] === null, 'ohne Lose → kein Los');
}

if (fail.length) { console.error(`FAIL pick-availability: ${pass} passed, ${fail.length} failed`); fail.forEach((f) => console.error('  ✗ ' + f)); process.exit(1); }
console.log(`PASS pick-availability: ${pass} passed, 0 failed`);
