// ═════════════════════════════════════════════════════════════════════
// B1 — Eingabeverlust kurz nach dem Öffnen der Artikelmaske.
// Ursache: Der Effekt, der die Maske neu aufsetzt (ProductDetail, Abhängigkeiten product/editing/draftSeeded), las die
// Eingaben aus `formRef` — dem Schnappschuss des LETZTEN Renders — und schrieb das Ergebnis per Updater über den neuesten
// Stand. Kippt `draftSeeded` (Galerie fertig geladen), läuft dieser Commit nicht synchron; React holt seinen Effekt erst
// nach, wenn die nächste Eingabe schon eingereiht ist. Die Eingabe fehlte im Schnappschuss und wurde überschrieben.
// Hier wird Reacts Reihenfolge nachgestellt: erst die eingereihte Eingabe, dann der Updater des Effekts.
// Run: node test/product-models/edit-input-loss.test.ts
// ═════════════════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const P = await import('../../src/core/products/edit-pending.ts');
type W = Record<string, unknown>;

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };

const produkt: W = { id: 'p1', brand: 'Cartier', name: 'Love', sku: 'CAR-1', plannedSalePrice: 4000, notes: '', condition: 'Very good', updatedAt: 'T1', images: [] };
const merkmale: W = { size: '17', karat: '18K' };
const basis = { form: { ...produkt }, attrs: { ...merkmale } };

/** Reacts Warteschlange: Updates in Reihenfolge auf den Stand anwenden. */
const lauf = <T,>(start: T, updates: Array<T | ((x: T) => T)>): T => updates.reduce<T>((s, u) => (typeof u === 'function' ? (u as (x: T) => T)(s) : u), start);

/** Der alte Effekt (bis v0.8.130): Eingaben aus dem Schnappschuss, Ergebnis über den neuesten Stand. */
const altUpdater = (frisch: W, schnappschuss: W) => {
  const neu = P.rebaseOnFresh(frisch, {}, P.pendingEdits(schnappschuss, basis.attrs, basis));
  return (_f: W) => ({ ...neu.form });
};
/** Der neue Effekt: der Updater rechnet auf dem neuesten Stand. */
const neuUpdater = (frisch: W) => P.rebaseFormUpdater(frisch, basis);

// U1 — Eingabe unmittelbar nach dem Öffnen: draftSeeded kippt, Effekt mit unverändertem Artikel, Eingabe schon eingereiht.
{
  const gerendert = { ...produkt };
  const eingabe = { ...gerendert, notes: 'Kratzer am Verschluss' };
  const alt = lauf<W>(gerendert, [eingabe, altUpdater(produkt, gerendert)]);
  ok(alt.notes === '', 'U1a Nachweis der Ursache: der alte Effekt (Schnappschuss) verwirft die eingereihte Notiz');
  const neu = lauf<W>(gerendert, [eingabe, neuUpdater(produkt)]);
  ok(neu.notes === 'Kratzer am Verschluss', 'U1b neu: die Notiz bleibt stehen');
}
// U2 — verzögertes Laden: der Artikel kommt (gleicher Stand) erst nach der Eingabe neu aus dem Store.
{
  const gerendert = { ...produkt };
  const neu = lauf<W>(gerendert, [{ ...gerendert, notes: 'früh' }, neuUpdater({ ...produkt })]);
  ok(neu.notes === 'früh' && neu.brand === 'Cartier', 'U2 verzögert geladener Artikel überschreibt die frühe Eingabe nicht');
}
// U3 — mehrere schnelle Änderungen vor dem Render, dann der Effekt.
{
  const g = { ...produkt };
  const a = { ...g, notes: 'a' }, b = { ...a, notes: 'ab', name: 'Love Bracelet' }, c = { ...b, plannedSalePrice: 4200 };
  const neu = lauf<W>(g, [a, b, c, neuUpdater(produkt)]);
  ok(neu.notes === 'ab' && neu.name === 'Love Bracelet' && neu.plannedSalePrice === 4200, 'U3 alle schnellen Änderungen bleiben (Notiz, Name, Preis)');
}
// U4 — Hintergrundaktualisierung während der Bearbeitung: ein anderes Feld kommt neu, die Eingabe bleibt.
{
  const frisch = { ...produkt, condition: 'Excellent', updatedAt: 'T2' };
  const neu = lauf<W>({ ...produkt }, [{ ...produkt, notes: 'meins' }, neuUpdater(frisch)]);
  ok(neu.notes === 'meins' && neu.condition === 'Excellent' && neu.updatedAt === 'T2', 'U4 frische Daten für unberührte Felder, die Eingabe bleibt darüber');
}
// U5 — dasselbe Feld wurde auch woanders geändert: die Eingabe gewinnt in der Maske (Zweitklick-Vertrag bleibt beim Aufrufer).
{
  const frisch = { ...produkt, notes: 'von PC2', updatedAt: 'T3' };
  const neu = lauf<W>({ ...produkt }, [{ ...produkt, notes: 'meins' }, neuUpdater(frisch)]);
  ok(neu.notes === 'meins', 'U5 gleiche Feldänderung woanders: die eigene Eingabe wird nicht still ersetzt');
}
// U6 — unveränderte Felder werden korrekt (frisch) initialisiert, keine veralteten Artikeldaten.
{
  const frisch = { ...produkt, brand: 'Cartier Paris', sku: 'CAR-2', updatedAt: 'T4' };
  const neu = lauf<W>({ ...produkt }, [neuUpdater(frisch)]);
  ok(neu.brand === 'Cartier Paris' && neu.sku === 'CAR-2' && neu.notes === '', 'U6 ohne Eingabe: alle Felder kommen vom aktuellen Artikel');
}
// U7 — Merkmale (Attribute): gleiche Regel.
{
  const g = { ...merkmale };
  const eingabe = { ...g, size: '18' };
  const neu = lauf<W>(g, [eingabe, P.rebaseAttrsUpdater({ ...merkmale, karat: '22K' }, basis)]);
  ok(neu.size === '18' && neu.karat === '22K', 'U7 Merkmal-Eingabe bleibt, frisches Merkmal kommt an');
  const weg = lauf<W>(g, [{ karat: '18K' }, P.rebaseAttrsUpdater({ ...merkmale }, basis)]);
  ok(!('size' in weg), 'U7b ein bewusst geleertes Merkmal bleibt geleert');
}
// U8 — Bilder gehören nicht zur Regel (Aufrufer entscheidet über draftSeeded).
{
  const neu = lauf<W>({ ...produkt, images: ['blob:a'] }, [neuUpdater(produkt)]);
  ok(Array.isArray(neu.images) && (neu.images as unknown[]).length === 0, 'U8 der Updater liefert die Artikelbilder; die Maske setzt ihren Entwurf selbst darüber');
}

// V — Verdrahtung in ProductDetail: Updater auf dem neuesten Stand, kein Schnappschuss mehr im setForm/setFormAttrs.
{
  const src = readFileSync(resolvePath(repo, 'src/pages/watches/ProductDetail.tsx'), 'utf8');
  const eff = src.slice(src.indexOf('KONFLIKT-RÜCKWEG — aktuelle Artikeldaten'), src.indexOf('}, [product, editing, draftSeeded]);'));
  ok(/setForm\(\(f\) => \(\{ \.\.\.\(formNeu\(f as Record<string, unknown>\)/.test(eff), 'V1 setForm rechnet mit dem neuesten Stand (formNeu(f))');
  ok(/setFormAttrs\(\(a\) => attrsNeu\(a as Record<string, unknown>\)/.test(eff), 'V2 setFormAttrs rechnet mit dem neuesten Stand (attrsNeu(a))');
  ok(!/neu\.form/.test(eff) && !/setFormAttrs\(neu\.attrs/.test(eff), 'V3 kein Überschreiben mit einem Schnappschuss-Ergebnis mehr');
  ok(eff.indexOf('setForm((f)') < eff.indexOf('formRef.current'), 'V4 formRef dient nur noch dem Hinweis nach einem neuen Artikelstand');
  ok(/images: draftSeeded \? f\.images : product\.images/.test(eff), 'V5 Bildentwurf-Regel (MEDIA-EDIT-PRESERVE) unverändert');
  // Artikelwechsel: dieselbe Route behielt die Instanz — Maske, Ausgangsstand und Entwurf des alten Artikels liefen mit.
  ok(/export function ProductDetail\(\) \{\s*const \{ id \} = useParams<\{ id: string \}>\(\);\s*return <ProductDetailPage key=\{id \?\? ''\} \/>;\s*\}/.test(src),
    'V6 jede Artikel-id ist eine frische Seite (key=id): keine Maske, kein Ausgangsstand, kein Entwurf vom vorigen Artikel');
  ok((src.match(/export function ProductDetail\b/g) ?? []).length === 1 && /function ProductDetailPage\(\)/.test(src), 'V7 genau ein Export, die Seite selbst ist intern');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B1 Eingabeverlust Artikelmaske: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
