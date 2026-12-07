/**
 * Artikelauswahl in Masken mit Zeilen (Invoice, Order): gemeinsame, reine Rechengrundlage.
 *
 * Eine Zeile verbraucht Stücke eines Artikels (und, wo Lose geführt werden, eines Loses). Die Auswahl
 * einer Zeile zeigt nur, was nach den ANDEREN Zeilen derselben Maske noch übrig ist; der eigene Artikel
 * einer Zeile bleibt in ihrer Auswahl. Bestandsregeln (was überhaupt verkaufbar ist, Reservierungen)
 * bleiben bei den Modulen — hier wird nur gezählt. Die harte Prüfung beim Speichern bleibt unberührt.
 */

export interface PickLine {
  productId: string;
  /** Stücke, die diese Zeile NEU aus dem Bestand braucht (Edit: schon gebuchte Stücke nicht mitzählen). */
  qty: number;
  /** Ausdrücklich gewähltes Los; leer = automatisch. */
  lotId?: string | null;
}

export interface PickLot { id: string; qtyRemaining: number }

const pos = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/** Stücke je Artikel, die die Zeilen (ohne `except`) schon belegen. */
export function usedByProduct(lines: readonly PickLine[], except?: number): Map<string, number> {
  const m = new Map<string, number>();
  lines.forEach((l, i) => {
    if (i === except || !l.productId) return;
    m.set(l.productId, (m.get(l.productId) || 0) + pos(l.qty));
  });
  return m;
}

/** Rest eines Artikels für Zeile `except`: Bestand minus die anderen Zeilen (nie unter 0). */
export function remainingFor(stock: number, productId: string, lines: readonly PickLine[], except?: number): number {
  return Math.max(0, pos(stock) - (usedByProduct(lines, except).get(productId) || 0));
}

/**
 * Darf Zeile `idx` den Artikel in ihrer Auswahl zeigen? Ja, wenn er ihr eigener ist, oder wenn nach den
 * anderen Zeilen noch mindestens ein Stück übrig ist.
 */
export function pickableFor(stock: number, productId: string, lines: readonly PickLine[], idx: number): boolean {
  if (lines[idx]?.productId === productId) return true;
  return remainingFor(stock, productId, lines, idx) >= 1;
}

/**
 * Ohne Bestandsgrenze (Order): führt schon eine ANDERE Zeile den Artikel? Der eigene Artikel der Zeile zählt nicht.
 * Mehr Stücke trägt dort die Menge der einen Zeile.
 */
export function inOtherLine(productId: string, lines: readonly PickLine[], idx: number): boolean {
  if (lines[idx]?.productId === productId) return false;
  return lines.some((l, i) => i !== idx && l.productId === productId);
}

/**
 * Los je Zeile, der Reihe nach: eine ausdrückliche Wahl bleibt; sonst das erste Los (FIFO-Reihenfolge der
 * Liste), das nach dem Verbrauch der Zeilen davor noch die Menge der Zeile hat — ein ausgeschöpftes Los wird
 * nicht noch einmal automatisch genommen. Reicht keines ganz, das erste mit Rest, sonst das erste überhaupt
 * (die Prüfung beim Speichern sagt dann, dass der Bestand nicht reicht).
 */
export function assignLots(
  lines: readonly PickLine[],
  lotsOf: (productId: string) => readonly PickLot[],
): (string | null)[] {
  const used = new Map<string, number>();
  const take = (id: string, n: number) => used.set(id, (used.get(id) || 0) + n);
  // Zuerst die ausdrücklich gewählten Lose — eine frühere automatische Zeile nimmt sie einer späteren Wahl nicht weg.
  const out: (string | null)[] = lines.map((l) => {
    if (!l.productId || !l.lotId) return null;
    const lot = lotsOf(l.productId).find((x) => x.id === l.lotId);
    if (!lot) return null;
    take(lot.id, pos(l.qty));
    return lot.id;
  });
  lines.forEach((l, i) => {
    if (!l.productId || out[i]) return;
    const lots = lotsOf(l.productId);
    const need = pos(l.qty);
    const rest = (lot: PickLot) => pos(lot.qtyRemaining) - (used.get(lot.id) || 0);
    const lot = lots.find((x) => rest(x) >= need) || lots.find((x) => rest(x) > 0) || lots[0];
    if (!lot) { out[i] = l.lotId || null; return; }
    take(lot.id, need);
    out[i] = lot.id;
  });
  return out;
}

/** Rest je Los nach allen Zeilen außer `except` (für die Los-Auswahl einer Zeile). */
export function lotRestFor(
  lots: readonly PickLot[], assigned: readonly (string | null)[], lines: readonly PickLine[], except: number,
): Map<string, number> {
  const used = new Map<string, number>();
  lines.forEach((l, i) => {
    const id = assigned[i];
    if (i === except || !id) return;
    used.set(id, (used.get(id) || 0) + pos(l.qty));
  });
  return new Map(lots.map((x) => [x.id, Math.max(0, pos(x.qtyRemaining) - (used.get(x.id) || 0))]));
}
