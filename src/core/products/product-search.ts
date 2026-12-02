// ════════════════════════════════════════════════════════════════════════════
// DIE Artikelsuche aller Auswahlfelder (Owner 02.12.2026: „die Suche aus Add variant überall").
//
//   • Suchtext = Anzeigename + Marke/Name/SKU/Zustand/alle fachlichen Merkmale (productSearchText)
//     + Karat-Kurzformen („18K WG", „WG") aus `karatSearchTerms`.
//   • Treffer = die ganze Eingabe als ein Stück ODER jedes Wort für sich, in beliebiger Reihenfolge
//     („Cartier Love WG", „WG love cartier").
//   • Nur zur Laufzeit, nichts wird gespeichert.
// ════════════════════════════════════════════════════════════════════════════
import type { Product } from '@/core/models/types';
import { productSearchText } from '@/core/utils/product-format';
import { productDisplayName } from './display-name';
import { karatSearchTerms } from './variant-seed';

/** Der Suchtext eines Artikels für jedes Auswahlfeld (klein geschrieben). */
export function productPickerSearchText(p: Product): string {
  return [productDisplayName(p), productSearchText(p), ...karatSearchTerms(p)]
    .map((v) => String(v ?? '').toLowerCase())
    .filter(Boolean)
    .join(' ');
}

/** Ganze Eingabe als ein Stück, sonst muss jedes Wort für sich vorkommen. Leere Eingabe trifft alles. */
export function matchesAllWords(hay: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const h = hay.toLowerCase();
  if (h.includes(q)) return true;
  const words = q.split(/\s+/).filter(Boolean);
  return words.length > 1 && words.every((w) => h.includes(w));
}

/** Trifft die Eingabe diesen Artikel? (für Listen ohne SearchSelect, z. B. die Transfer-Auswahl) */
export function productMatchesQuery(p: Product, query: string): boolean {
  return matchesAllWords(productPickerSearchText(p), query);
}
