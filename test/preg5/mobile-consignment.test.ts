// ════════════════════════════════════════════════════════════════════════════
// PRE-G5 MOBILE CONSIGNMENT — die Befehlsseite des Telefons, ohne DOM und ohne Primary.
// Run: node test/preg5/mobile-consignment.test.ts
//
// Eine Kommission legt am Rechner mit EINEM Klick zwei Dinge an: den Artikel des Einlieferers und
// die Kommission daran — in einer Transaktion, mit Duplikatsfrage, Auszahlungsmodell und
// Medienweg. Das Telefon darf davon NICHTS nachbauen; es stellt denselben Auftrag.
//
// Geprueft wird:
//   §1 was ein Rumpf traegt — und was er nie tragen darf (Einstand, Menge, Herkunft, Nummer),
//   §2 die drei Auszahlungsmodelle und ihre Parameter, jeweils nur die eigenen,
//   §3 Aendern: nur Geaendertes, immer die Fassung, das Modell nur solange der Primary es erlaubt,
//   §4 Galerie: behaltene Bilder nach ihrer Medienkennung, neue nach ihrer Ablagekennung,
//   §5 Verkauf, Auszahlung, Ruecknahme — und der Fehlbetrag nur auf ausdrueckliche Antwort,
//   §6 AI: nur beschreibende Felder, nur leere,
//   §7 Verdrahtung und Vokabeln: eine Schreibsicherheit, ein Feldschema, die Woerter des Hauses.
// ════════════════════════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath, join } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (p: string): string => readFileSync(join(repo, p), 'utf8').replace(/\r\n/g, '\n');

let PASS = 0;
const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const groups: Array<[string, number]> = [];
let mark = 0;
const group = (name: string): void => { groups.push([name, PASS - mark]); mark = PASS; };
const J = (v: unknown): string => {
  if (Array.isArray(v)) return '[' + v.map(J).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v as object).sort()
      .map((k) => JSON.stringify(k) + ':' + J((v as Record<string, unknown>)[k])).join(',') + '}';
  }
  return JSON.stringify(v) ?? 'null';
};

// Beide Dateien woertlich — so, wie die Handy-Seite sie einbettet. Die Kommissionsseite BENUTZT
// den Auftraggeber der Reparaturseite; genau das wird hier mitbewiesen.
const sandbox: Record<string, unknown> = {};
new Function('self', src('src-tauri/src/sync/mobile_repair_commands.js'))(sandbox);
new Function('self', src('src-tauri/src/sync/mobile_consignment_commands.js'))(sandbox);
type Ergebnis = { ok: boolean; code?: string; body?: Record<string, unknown> };
interface Api {
  MAX_PHOTOS: number;
  PAYOUT_MODELS: string[]; PAYOUT_METHODS: string[]; PRODUCT_TEXT_FIELDS: string[];
  EDIT_FIELDS: string[]; AI_FIELDS: string[];
  payoutPart(form: Record<string, unknown>): { ok: boolean; code?: string; payout?: Record<string, unknown> };
  createBody(form: Record<string, unknown>, ids?: string[], opts?: { acknowledgeDuplicate?: boolean }): Ergebnis;
  editBody(con: Record<string, unknown>, form: Record<string, unknown>): Ergebnis;
  editHasChanges(body: Record<string, unknown>): boolean;
  galleryPlan(slots: unknown[]): Array<Record<string, string>>;
  galleryUnchanged(plan: Array<Record<string, string>>, mediaIds: string[]): boolean;
  galleryBody(productId: string, plan: unknown[]): Ergebnis;
  saleBody(con: Record<string, unknown>, form: Record<string, unknown>, opts?: { acknowledgeShortfall?: boolean }): Ergebnis;
  payoutBody(con: Record<string, unknown>, form: Record<string, unknown>): Ergebnis;
  returnBody(con: Record<string, unknown>): Ergebnis;
  applyAiSuggestions(form: Record<string, unknown>, s: unknown): number;
  duplicateQuery(form: Record<string, unknown>): Record<string, unknown>;
  copyDetails(match: Record<string, unknown>, opts?: { hasPhotos?: boolean }): Record<string, never> & {
    categoryId: string; brand: string; name: string; condition: string; taxScheme: string;
    itemNotes: string; attributes: Record<string, unknown>; scopeOfDelivery: string[]; mediaKeys: string[];
    plannedSalePrice: number | null; minSalePrice: number | null; maxSalePrice: number | null;
  };
}
const M = sandbox.MobileConsignment as unknown as Api;

const KOMMISSION = {
  id: 'con-1', consignmentNumber: 'CON-2026-0007', consignorId: 'cust-1', productId: 'prod-1',
  agreedPrice: 500, minimumPrice: 450, expiryDate: '2026-12-31', notes: 'Karton dabei',
  payoutModel: 'percent', commissionRate: 20, excessSplitPct: null, payoutLocked: false,
  status: 'active', revision: 3,
};

// ══════════════════════════════════════════════════════════════════════════════
// §1 — Anlegen: was mitreist, und was der Primary allein bestimmt
// ══════════════════════════════════════════════════════════════════════════════
{
  const form = {
    consignorId: 'cust-1', categoryId: 'cat-watch', brand: 'Rolex', name: 'Datejust 36',
    condition: 'Excellent', sku: ' RLX-9 ', attributes: { year: 2019 }, scopeOfDelivery: ['Box', 'Papers'],
    agreedPrice: '500', minimumPrice: '450', expiryDate: '2026-12-31', notes: 'Karton dabei',
    payoutModel: 'percent', commissionRate: '20',
  };
  const r = M.createBody(form, ['a'.repeat(64)]) as Required<Ergebnis>;
  ok(r.ok, '§1 ein vollstaendiger Eingang wird angenommen');
  const b = r.body as Record<string, unknown>;
  const product = b.product as Record<string, unknown>;
  ok(b.consignorId === 'cust-1' && b.agreedPrice === 500 && b.minimumPrice === 450,
    `§1 Einlieferer und Betraege reisen als Zahlen (${J({ c: b.consignorId, a: b.agreedPrice, m: b.minimumPrice })})`);
  ok(product.categoryId === 'cat-watch' && product.brand === 'Rolex' && product.sku === 'RLX-9',
    `§1 der Artikel traegt Kategorie, Marke und die getippte SKU getrimmt (${J(product)})`);
  ok(J(product.attributes) === J({ year: 2019 }) && J(product.scopeOfDelivery) === J(['Box', 'Papers']),
    '§1 …die Merkmale der Kategorie und der Lieferumfang gehen mit');
  ok(J(b.stagingIds) === J(['a'.repeat(64)]), '§1 Bilder reisen als Ablagekennungen, nie als Bytes');
  ok(!('acknowledgeDuplicate' in b), '§1 die Duplikatsantwort reist NICHT vorsorglich mit');

  // Was der Primary selbst setzt, darf nirgends im Rumpf stehen.
  const verboten = ['purchasePrice', 'stockStatus', 'sourceType', 'quantity', 'consignmentNumber',
    'commissionAmount', 'payoutAmount', 'status', 'revision', 'branchId', 'tenantId', 'productId', 'images'];
  const text = J(b);
  const treffer = verboten.filter((f) => new RegExp(`"${f}"\\s*:`).test(text));
  ok(treffer.length === 0, `§1 kein Feld des Primary im Rumpf (${treffer.join(', ') || 'keins'})`);

  ok((M.createBody({ ...form, consignorId: '' }) as Ergebnis).code === 'CONSIGNOR_REQUIRED', '§1 ohne Einlieferer geht nichts hinaus');
  ok((M.createBody({ ...form, categoryId: '' }) as Ergebnis).code === 'CATEGORY_REQUIRED', '§1 ohne Kategorie auch nicht');
  ok((M.createBody({ ...form, agreedPrice: '0' }) as Ergebnis).code === 'AGREED_PRICE_REQUIRED', '§1 …und nicht ohne vereinbarten Preis');
  const viele = Array.from({ length: 12 }, (_, i) => String(i).padStart(64, '0'));
  const begrenzt = M.createBody(form, viele) as Required<Ergebnis>;
  ok((begrenzt.body.stagingIds as string[]).length === M.MAX_PHOTOS && M.MAX_PHOTOS === 8,
    `§1 hoechstens acht Bilder — dieselbe Zahl wie MAX_REMOTE_IMAGES (${(begrenzt.body.stagingIds as string[]).length})`);
  const bestaetigt = M.createBody(form, [], { acknowledgeDuplicate: true }) as Required<Ergebnis>;
  ok(bestaetigt.body.acknowledgeDuplicate === true, '§1 „Trotzdem anlegen" sagt es ausdruecklich');
}
group('§1 Anlegen');

// ══════════════════════════════════════════════════════════════════════════════
// §2 — Die drei Auszahlungsmodelle, jedes mit NUR seinen Parametern
// ══════════════════════════════════════════════════════════════════════════════
{
  const prozent = M.payoutPart({ payoutModel: 'percent', commissionRate: '20', excessSplitPct: '40' });
  ok(prozent.ok && J(prozent.payout) === J({ model: 'percent', commissionRate: 20 }),
    `§2 percent traegt den Satz — und NICHT den Anteil eines fremden Modells (${J(prozent.payout)})`);
  const fest = M.payoutPart({ payoutModel: 'consignor_fixed', commissionRate: '20', excessSplitPct: '40' });
  ok(fest.ok && J(fest.payout) === J({ model: 'consignor_fixed' }),
    `§2 consignor_fixed traegt gar keinen Parameter (${J(fest.payout)})`);
  const split = M.payoutPart({ payoutModel: 'cost_split', commissionRate: '20', excessSplitPct: '40' });
  ok(split.ok && J(split.payout) === J({ model: 'cost_split', excessSplitPct: 40 }),
    `§2 cost_split traegt den Shop-Anteil (${J(split.payout)})`);

  ok(M.payoutPart({ payoutModel: 'fixed' }).code === 'PAYOUT_MODEL_REQUIRED',
    '§2 das Altmodell `fixed` bietet das Telefon nicht an');
  ok(M.payoutPart({ payoutModel: 'percent', commissionRate: '' }).code === 'COMMISSION_RATE_REQUIRED',
    '§2 percent ohne Satz geht nicht hinaus');
  ok(M.payoutPart({ payoutModel: 'percent', commissionRate: '120' }).code === 'COMMISSION_RATE_REQUIRED',
    '§2 …und ein Satz ueber 100 auch nicht');
  for (const schlecht of ['0', '100', '']) {
    ok(M.payoutPart({ payoutModel: 'cost_split', excessSplitPct: schlecht }).code === 'SPLIT_REQUIRED',
      `§2 cost_split verlangt 1–99 Prozent (${schlecht || 'leer'})`);
  }
}
group('§2 Auszahlungsmodelle');

// ══════════════════════════════════════════════════════════════════════════════
// §3 — Aendern: nur Geaendertes, immer die Fassung
// ══════════════════════════════════════════════════════════════════════════════
{
  const unveraendert = M.editBody(KOMMISSION, {
    agreedPrice: '500', minimumPrice: '450', expiryDate: '2026-12-31', notes: 'Karton dabei',
  }) as Required<Ergebnis>;
  ok(!M.editHasChanges(unveraendert.body), `§3 nichts geaendert = kein Auftrag (${J(unveraendert.body)})`);

  const geaendert = M.editBody(KOMMISSION, {
    agreedPrice: '560', minimumPrice: '450', expiryDate: '2026-12-31', notes: 'Karton dabei',
  }) as Required<Ergebnis>;
  ok(J(Object.keys(geaendert.body).sort()) === J(['agreedPrice', 'expectedRevision', 'id']),
    `§3 nur das geaenderte Feld und die Fassung (${J(geaendert.body)})`);
  ok(geaendert.body.expectedRevision === 3, '§3 …und zwar die GELESENE Fassung');

  // Ein Feld, das die Maske nicht zeigt, wird nicht verglichen — sonst leerte es einen Wert.
  const ohneFeld = M.editBody(KOMMISSION, { agreedPrice: '560' }) as Required<Ergebnis>;
  ok(!('notes' in ohneFeld.body) && !('expiryDate' in ohneFeld.body),
    `§3 keine Phantomfelder aus dem gelesenen Stand (${J(ohneFeld.body)})`);

  const mitModell = M.editBody(KOMMISSION, { payoutModel: 'cost_split', excessSplitPct: '40' }) as Required<Ergebnis>;
  ok(J(mitModell.body.payout) === J({ model: 'cost_split', excessSplitPct: 40 }),
    `§3 ein geaendertes Auszahlungsmodell reist mit (${J(mitModell.body.payout)})`);
  const gleichesModell = M.editBody(KOMMISSION, { payoutModel: 'percent', commissionRate: '20' }) as Required<Ergebnis>;
  ok(!('payout' in gleichesModell.body), '§3 …ein unveraendertes nicht');

  const gesperrt = M.editBody({ ...KOMMISSION, payoutLocked: true }, {
    payoutModel: 'cost_split', excessSplitPct: '40', agreedPrice: '560',
  }) as Required<Ergebnis>;
  ok(!('payout' in gesperrt.body) && gesperrt.body.agreedPrice === 560,
    `§3 ist das Modell gesperrt, reist es nicht — der Rest schon (${J(gesperrt.body)})`);
}
group('§3 Aendern');

// ══════════════════════════════════════════════════════════════════════════════
// §4 — Die Galerie: Identitaet, nicht Stelle
// ══════════════════════════════════════════════════════════════════════════════
{
  const plan = M.galleryPlan([
    { mediaId: 'm-1', src: '/api/media?key=k1' },
    { stagingId: 'b'.repeat(64) },
    { mediaId: 'm-2' },
  ]);
  ok(J(plan) === J([{ keep: 'm-1' }, { stagingId: 'b'.repeat(64) }, { keep: 'm-2' }]),
    `§4 behaltene Bilder nennen ihre MEDIENKENNUNG, neue ihre Ablagekennung (${J(plan)})`);
  ok(M.galleryUnchanged([{ keep: 'm-1' }, { keep: 'm-2' }], ['m-1', 'm-2']), '§4 dieselbe Folge = unveraendert');
  ok(!M.galleryUnchanged([{ keep: 'm-2' }, { keep: 'm-1' }], ['m-1', 'm-2']), '§4 eine andere Reihenfolge ist eine Aenderung');
  ok(!M.galleryUnchanged([{ keep: 'm-1' }], ['m-1', 'm-2']), '§4 ein entferntes Bild auch');
  const body = M.galleryBody('prod-1', plan) as Required<Ergebnis>;
  ok(J(Object.keys(body.body).sort()) === J(['gallery', 'id']),
    `§4 der Auftrag nennt genau Artikel und Galerie — kein Textfeld daneben (${J(Object.keys(body.body))})`);
  ok((M.galleryBody('', plan) as Ergebnis).code === 'PRODUCT_REQUIRED', '§4 ohne Artikel kein Galerieauftrag');
}
group('§4 Galerie');

// ══════════════════════════════════════════════════════════════════════════════
// §5 — Verkauf, Auszahlung, Ruecknahme
// ══════════════════════════════════════════════════════════════════════════════
{
  const verkauf = M.saleBody(KOMMISSION, { buyerId: 'cust-9', salePrice: '650', specialMark: false, consignorTaxScheme: 'ZERO' }) as Required<Ergebnis>;
  ok(verkauf.ok && verkauf.body.salePrice === 650 && verkauf.body.specialMark === false
    && verkauf.body.expectedRevision === 3 && !('acknowledgeShortfall' in verkauf.body) && verkauf.body.consignorTaxScheme === 'ZERO',
    `§5 ein Verkauf nennt Kaeufer, Preis, Belegkreis, Fassung und die Einkaufs-VAT (${J(verkauf.body)})`);
  // MIXED-INVOICE P2 (D2) — die Einkaufs-VAT des Einlieferers ist Pflicht und nie vorbelegt.
  ok((M.saleBody(KOMMISSION, { buyerId: 'cust-9', salePrice: '650' }) as Ergebnis).code === 'CONSIGNOR_VAT_REQUIRED',
    '§5 ohne gewaehlte Einkaufs-VAT geht kein Verkauf hinaus');
  ok((M.saleBody(KOMMISSION, { buyerId: 'cust-1', salePrice: '650' }) as Ergebnis).code === 'BUYER_IS_CONSIGNOR',
    '§5 der Kaeufer darf nicht der Einlieferer sein — das waere eine Ruecknahme');
  ok((M.saleBody(KOMMISSION, { buyerId: 'cust-9', salePrice: '0' }) as Ergebnis).code === 'SALE_PRICE_REQUIRED',
    '§5 ohne Preis kein Verkauf');
  const bestaetigt = M.saleBody(KOMMISSION, { buyerId: 'cust-9', salePrice: '300', consignorTaxScheme: 'ZERO' }, { acknowledgeShortfall: true }) as Required<Ergebnis>;
  ok(bestaetigt.body.acknowledgeShortfall === true,
    '§5 der Fehlbetrag wird erst NACH dem Nein des Primary ausdruecklich bestaetigt');
  // Kein Nachrechnen am Telefon: keine Abrechnung, kein Boden, keine Multiplikation mit einem Satz.
  const befehleOhneKommentar = src('src-tauri/src/sync/mobile_consignment_commands.js')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(!/floor/i.test(befehleOhneKommentar)
    && !/computeConsignmentSale|commissionAmount|payoutAmount/.test(befehleOhneKommentar)
    && !/\*\s*(rate|commissionRate|salePrice|agreedPrice|excessSplitPct)/i.test(befehleOhneKommentar),
    '§5 …das Telefon rechnet den Boden NICHT nach (keine zweite Abrechnung)');

  const auszahlung = M.payoutBody(KOMMISSION, { amount: '120.5', method: 'cash', reference: 'Beleg 7' }) as Required<Ergebnis>;
  ok(auszahlung.ok && auszahlung.body.amount === 120.5 && auszahlung.body.method === 'cash'
    && auszahlung.body.reference === 'Beleg 7' && auszahlung.body.expectedRevision === 3,
    `§5 eine Auszahlung nennt Betrag, Weg, Hinweis und Fassung (${J(auszahlung.body)})`);
  ok((M.payoutBody(KOMMISSION, { amount: '0', method: 'cash' }) as Ergebnis).code === 'AMOUNT_REQUIRED', '§5 kein Betrag, keine Auszahlung');
  ok((M.payoutBody(KOMMISSION, { amount: '10', method: 'erfunden' }) as Ergebnis).code === 'METHOD_REQUIRED', '§5 ein erfundener Zahlweg wird hier schon abgewiesen');

  const zurueck = M.returnBody(KOMMISSION) as Required<Ergebnis>;
  ok(J(Object.keys(zurueck.body).sort()) === J(['consignmentId', 'expectedRevision']),
    `§5 die Ruecknahme nennt genau Kommission und Fassung (${J(zurueck.body)})`);
}
group('§5 Handlungen');

// ══════════════════════════════════════════════════════════════════════════════
// §6 — AI schlaegt vor, sie entscheidet nicht
// ══════════════════════════════════════════════════════════════════════════════
{
  const form: Record<string, unknown> = { brand: 'Rolex', name: '', condition: '', agreedPrice: '500', payoutModel: 'percent' };
  const gefuellt = M.applyAiSuggestions(form, {
    brand: 'Omega', name: 'Datejust 36', condition: 'Excellent',
    agreedPrice: 9999, payoutModel: 'cost_split', consignorId: 'fremd', sku: 'AI-1', commissionRate: 90,
  });
  ok(gefuellt === 2 && form.brand === 'Rolex' && form.name === 'Datejust 36' && form.condition === 'Excellent',
    `§6 nur LEERE Felder werden gefuellt, getippte bleiben (${gefuellt}, ${J(form)})`);
  ok(form.agreedPrice === '500' && form.payoutModel === 'percent' && !('consignorId' in form) && !('sku' in form)
    && !('commissionRate' in form),
    `§6 Preis, Auszahlungsmodell, Einlieferer und Nummer kann die AI NICHT bestimmen (${J(form)})`);
  ok(J(M.AI_FIELDS) === J(['brand', 'name', 'condition']),
    `§6 …weil sie genau drei beschreibende Felder anfassen darf (${J(M.AI_FIELDS)})`);
}
group('§6 AI-Leitplanken');

// ══════════════════════════════════════════════════════════════════════════════
// §7 — Verdrahtung und Vokabeln
// ══════════════════════════════════════════════════════════════════════════════
{
  const befehle = src('src-tauri/src/sync/mobile_consignment_commands.js');
  const ui = src('src-tauri/src/sync/mobile_consignment_ui.js');
  const seite = src('src-tauri/src/sync/mobile_page.rs');

  // EINE Schreibsicherheit: die Kommissionsmaske baut keinen zweiten Auftraggeber.
  ok(/MobileRepair\.createClient\(/.test(ui) && !/function createClient/.test(befehle),
    '§7 die Kommission benutzt den vorhandenen durablen Auftraggeber — keine zweite Schreibsicherheit');
  ok(!ui.includes('/api/sync/push') && !befehle.includes('/api/sync/push'),
    '§7 nichts geht ueber den Abgleichkanal — Kommissionen reisen als Befehl');
  ok(!/fetch\(\s*'\/api\/command'/.test(ui), '§7 …und die Oberflaeche spricht nie selbst mit `/api/command`');
  for (const op of ['consignments.list', 'consignments.get', 'consignments.create', 'consignments.update',
    'consignments.record_sale', 'consignments.record_payout', 'consignments.mark_returned',
    'products.get', 'products.update', 'customers.list', 'customers.create']) {
    ok(ui.includes(`'${op}'`), `§7 die Maske benutzt den vorhandenen Weg ${op}`);
  }
  for (const verboten of ['consignments.return_after_sale', 'consignments.cancel_sale', 'products.create']) {
    ok(!ui.includes(verboten), `§7 …und NICHT ${verboten} (bewusst nicht mobil)`);
  }

  // Das Feldschema ist dasselbe wie im Anlegeformular — keine zweite Feldliste.
  ok(/SCHEMA\.categories/.test(ui) && /catById\(/.test(ui) && /makeControl\(a, CN_ATTR_PREFIX\)/.test(ui)
    && /readAttr\(a, CN_ATTR_PREFIX\)/.test(ui) && /dependsSatisfied\(a, CN_ATTR_PREFIX\)/.test(ui),
    '§7 Kategorie und Merkmale kommen aus dem vorhandenen Feldschema (SSOT), nicht aus einer Kopie');
  ok(/aiApplyToForm\(data\.result \|\| \{\}, \{/.test(ui),
    '§7 die AI-Uebernahme ist die vorhandene — nur mit den Feldern DIESER Maske');
  ok(/const ROW_PREFIX = \{ 'attr_': 'row_', 'pea_': 'perow_', 'cna_': 'cnrow_' \};/.test(seite),
    '§7 der dritte Feldsatz hat seinen eigenen Zeilen-Prefix (sonst versteckte er fremde Zeilen)');
  ok(/include_str!\("mobile_consignment\.html"\)/.test(seite)
    && /include_str!\("mobile_consignment_commands\.js"\)/.test(seite)
    && /include_str!\("mobile_consignment_ui\.js"\)/.test(seite),
    '§7 alle drei Dateien sind in die Seite eingebettet');
  ok(seite.indexOf('mobile_consignment_commands.js') > seite.indexOf('mobile_repair_commands.js'),
    '§7 …und zwar NACH dem Auftraggeber, den sie benutzt');
  ok(/'consignHome', 'formConsign'/.test(seite) && /mode === 'consign'/.test(seite),
    '§7 der Vorfilter kennt die Betriebsart und ihre Schirme');

  // Die Vokabeln gehoeren dem Haus (Lehre aus R4C.4).
  const listeAus = (text: string, name: string): string[] => {
    const m = new RegExp(`export const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\]`).exec(text);
    return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
  };
  const hausModelle = listeAus(src('src/core/consignment/payout-edit.ts'), 'PAYOUT_MODELS');
  ok(hausModelle.length === 3 && J(M.PAYOUT_MODELS) === J(hausModelle),
    `§7 Auszahlungsmodelle == PAYOUT_MODELS des Hauses (${J(hausModelle)})`);
  const hausWege = listeAus(src('src/core/consignment/consignment-finance.ts'), 'CONSIGNMENT_PAYOUT_METHODS');
  ok(hausWege.length === 4 && J(M.PAYOUT_METHODS) === J(hausWege),
    `§7 Auszahlungswege == CONSIGNMENT_PAYOUT_METHODS (${J(hausWege)})`);

  // Die Registry bleibt, wie sie ist: kein neuer Name.
  const rust = src('src-tauri/src/bridge.rs');
  const liste = rust.slice(rust.indexOf('pub const REMOTE_OPS'), rust.indexOf('];', rust.indexOf('pub const REMOTE_OPS')));
  // PRE-G5 — genau EINE neue Auskunft: die Duplikatsfrage samt 'Copy details' aus der Autoritaet.
  // Seit Correct VAT (v0.8.132, 227 Namen) kamen genau drei Namen hinzu, alle am Ende der Liste: item_costs.change +
  // item_costs.product.get (Additional Costs, b73b60b0) und stock_adjustments.period.get (UX-0136, 091fd1e1).
  const namen = liste.match(/OP_[A-Z0-9_]+/g) ?? [];
  ok(namen.length === 230 && J(namen.slice(-4, -1)) === J(['OP_ITEM_COSTS_CHANGE', 'OP_ITEM_COSTS_PRODUCT_GET', 'OP_PRODUCTS_BY_PHOTO_GET'])
    && namen[namen.length - 1] === 'OP_STOCK_ADJUSTMENTS_PERIOD_GET' && new Set(namen).size === namen.length,
    `§7 die Registry zaehlt 230 Namen ohne Doppelte (227 bis Correct VAT + ITEM COSTS 2 + STOCK ADJUSTMENTS PERIOD 1; jetzt ${namen.length})`);
  const perms = src('src/core/bridge/command-permissions.ts');
  for (const op of ['consignments.create', 'consignments.update', 'consignments.record_sale', 'consignments.record_payout', 'consignments.mark_returned']) {
    const konst = 'OP_' + op.toUpperCase().replace(/\./g, '_');
    ok(namen.includes(konst) && new RegExp(`'${op.replace('.', '\\.')}': admin\\('ConsignmentDetail: perm\\.canManageConsignments'\\)`).test(perms),
      `§7 ${op}: in REMOTE_OPS und weiter nur mit canManageConsignments erlaubt`);
  }
  ok(/OP_PRODUCTS_DUPLICATES_GET: &str = "products.duplicates.get"/.test(rust), '§7 …und Rust kennt sie namentlich');
  ok(ui.includes("'products.duplicates.get'"), '§7 die Maske fragt sie, statt Duplikate selbst zu suchen');
  const registry = src('src/core/bridge/command-registry.ts');
  for (const op of ['consignments.create', 'consignments.update', 'consignments.record_sale',
    'consignments.record_payout', 'consignments.mark_returned', 'products.update', 'customers.create']) {
    ok(registry.includes(`'${op}'`), `§7 ${op} stand schon in der Erlaubnisliste`);
  }
}
group('§7 Verdrahtung und Vokabeln');

// ══════════════════════════════════════════════════════════════════════════════
// §8 — „Copy details": dieselbe Feldmenge und dieselbe Bedeutung wie am Rechner
//
// Der Rechner ist die SSOT (ConsignmentList, onCopyDetails). Was er uebernimmt, wird hier aus
// seinem Quelltext GELESEN und gegen die Uebernahme des Telefons gehalten — so kann keine
// zweite Kopiersemantik entstehen, auch nicht spaeter.
// ══════════════════════════════════════════════════════════════════════════════
{
  const liste = src('src/pages/consignments/ConsignmentList.tsx');
  const block = /onCopyDetails=\{\(id\) => \{([\s\S]*?)\n        \}\}/.exec(liste)?.[1] ?? '';
  const rechnerFelder = [...block.matchAll(/^\s{12}([a-zA-Z]+):/gm)].map((m) => m[1]);
  ok(rechnerFelder.length >= 10, `§8 der Uebernahmeblock des Rechners ist lesbar (${J(rechnerFelder)})`);

  const treffer = {
    id: 'prod-9', brand: 'Rolex', name: 'Datejust 41', sku: 'RLX-1', categoryId: 'cat-watch',
    condition: 'Pre-Owned', taxScheme: 'MARGIN', notes: 'Kratzer am Boden',
    plannedSalePrice: 900, minSalePrice: 800, maxSalePrice: 1000, scopeOfDelivery: ['Box'],
    attributes: { dial: 'Silver', reference_number: '126334' },
    mediaKeys: ['k-1', 'k-2'], matchClass: 'POSSIBLE', reasons: ['brand+model'],
  };
  const leer = M.copyDetails(treffer, { hasPhotos: false });

  // 1) Was der Rechner uebernimmt UND der Kommissionsvertrag traegt, uebernimmt auch das Telefon.
  const vertrag = [...(/export const CONSIGNMENT_PRODUCT_FIELDS = \[([\s\S]*?)\]/.exec(src('src/core/data/write-payloads.ts'))?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const mobilName = { itemNotes: 'notes' } as Record<string, string>;
  const mobilFelder = Object.keys(leer).map((k) => mobilName[k] ?? k);
  const sollen = rechnerFelder.filter((f) => vertrag.includes(f) && f !== 'attributes');
  const fehlen = sollen.filter((f) => !mobilFelder.includes(f));
  ok(fehlen.length === 0, `§8 jedes uebernommene Feld des Rechners, das die Kommission traegt, uebernimmt auch das Telefon (fehlt: ${fehlen.join(', ') || 'keins'})`);
  ok(leer.taxScheme === 'MARGIN' && leer.itemNotes === 'Kratzer am Boden' && leer.condition === 'Pre-Owned'
    && leer.categoryId === 'cat-watch' && leer.brand === 'Rolex' && leer.name === 'Datejust 41'
    && J(leer.scopeOfDelivery) === J(['Box']),
    `§8 …mit den Werten des gefundenen Artikels (${J(leer)})`);

  // 2) Die drei Verkaufsvorstellungen. Am Rechner kopiert sie derselbe Klick, und der Anlageweg
  //    SPEICHERT sie am erzeugten Artikel — der echte Pfad steht hier als Nagel im Quelltext.
  //    Deshalb traegt der Fernvertrag sie seit PRE-G5, und deshalb hat das Telefon drei Felder.
  const anlage = src('src/stores/productStore.ts');
  ok(/data\.plannedSalePrice \|\| null,\s*\n\s*data\.minSalePrice \|\| null, data\.maxSalePrice \|\| null,/.test(anlage),
    '§8 der Anlageweg schreibt die drei Preise wirklich in die Artikelzeile (planned/min/max)');
  for (const preis of ['plannedSalePrice', 'minSalePrice', 'maxSalePrice']) {
    ok(rechnerFelder.includes(preis) && vertrag.includes(preis) && (preis in leer),
      `§8 ${preis}: der Rechner uebernimmt ihn, der Kommissionsvertrag traegt ihn, das Telefon kopiert ihn`);
  }
  ok(leer.plannedSalePrice === 900 && leer.minSalePrice === 800 && leer.maxSalePrice === 1000,
    `§8 …mit den Werten des gefundenen Artikels (${J([leer.plannedSalePrice, leer.minSalePrice, leer.maxSalePrice])})`);
  // Kein Feld ohne Weg: was die Maske traegt, reist auch im Anlagerumpf mit.
  const mitPreisen = M.createBody({
    consignorId: 'cust-1', categoryId: 'cat-watch', brand: 'Rolex', name: 'Datejust 41',
    agreedPrice: '500', payoutModel: 'percent', commissionRate: '15',
    plannedSalePrice: '900', minSalePrice: '800', maxSalePrice: '1000',
  }, [], {});
  const pProd = (mitPreisen.body?.product ?? {}) as Record<string, unknown>;
  ok(mitPreisen.ok === true && pProd.plannedSalePrice === 900 && pProd.minSalePrice === 800
    && pProd.maxSalePrice === 1000,
    `§8 …und sie reisen als Zahlen im Anlagerumpf mit (${J(pProd)})`);
  const ohnePreise = M.createBody({
    consignorId: 'cust-1', categoryId: 'cat-watch', brand: 'Rolex', name: 'Datejust 41',
    agreedPrice: '500', payoutModel: 'percent', commissionRate: '15',
    plannedSalePrice: '', minSalePrice: '', maxSalePrice: '',
  }, [], {});
  ok(!('plannedSalePrice' in ((ohnePreise.body?.product ?? {}) as Record<string, unknown>)),
    '§8 …ein leeres Feld reist gar nicht mit, statt als Null zu gelten');

  // 3) Referenz ja (der Rechner macht es auch), Seriennummer nie, SKU nie.
  ok(leer.attributes.reference_number === '126334', '§8 die Referenznummer wird uebernommen — wie am Rechner');
  ok(!('sku' in leer), '§8 die SKU wird NIE uebernommen — sie gehoert dem neuen Stueck');
  const strippt = src('src/core/products/duplicate-dismiss.ts');
  ok(/delete out\.serial_number;/.test(strippt) && /delete \(out as \{ serialNo\?: unknown \}\)\.serialNo;/.test(strippt),
    '§8 …und die Seriennummer streicht das HAUS (copiedAttributes), nicht das Telefon');
  ok(!/serial/i.test(src('src-tauri/src/sync/mobile_consignment_commands.js')),
    '§8 …das Telefon kennt das Wort nicht einmal');

  // 4) Bilder nur in ein LEERES Ziel — dieselbe Regel wie am Rechner.
  ok(/images: \(f\.images && f\.images\.length > 0\) \? f\.images : \[\.\.\.\(src\.images \|\| \[\]\)\]/.test(liste),
    '§8 der Rechner behaelt eigene Bilder und kopiert nur in ein leeres Ziel');
  ok(J(leer.mediaKeys) === J(['k-1', 'k-2']), `§8 …ohne eigene Fotos kopiert das Telefon die Bilder mit (${J(leer.mediaKeys)})`);
  const voll = M.copyDetails(treffer, { hasPhotos: true });
  ok(J(voll.mediaKeys) === J([]) && voll.taxScheme === 'MARGIN',
    `§8 …mit eigenen Fotos bleiben die eigenen, der Rest wird trotzdem uebernommen (${J(voll.mediaKeys)})`);
}
group('§8 Copy-Details-Paritaet');

// ══════════════════════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════════════════════
// §9 — BUSINESS-DATE: der Tag der Vereinbarung reist im Auftrag, ausgeschrieben
// ══════════════════════════════════════════════════════════════════════════════
{
  const telefon: Record<string, unknown> = {};
  new Function('self', src('src-tauri/src/sync/mobile_business_date.js'))(telefon);
  const MBD = telefon.MobileBusinessDate as { pickDate(v: unknown, label: string, nowMs?: number): { ok: boolean; date?: string; message?: string } };
  const JETZT = Date.parse('2026-09-30T10:00:00.000Z');
  const form = {
    consignorId: 'cust-1', categoryId: 'cat-watch', brand: 'Rolex', name: 'Datejust 36',
    agreedPrice: '500', payoutModel: 'percent', commissionRate: '20',
  };
  const frueher = M.createBody({ ...form, agreementDate: MBD.pickDate('2026-08-15', 'Agreement date', JETZT).date }) as Required<Ergebnis>;
  ok(frueher.ok && frueher.body.agreementDate === '2026-08-15', `§9 der gewaehlte Tag reist beim Anlegen mit (${J(frueher.body.agreementDate)})`);
  const heute = M.createBody({ ...form, agreementDate: MBD.pickDate('', 'Agreement date', JETZT).date }) as Required<Ergebnis>;
  ok(heute.body.agreementDate === '2026-09-30', '§9 ohne Wahl schreibt die Maske „heute" aus — der Auftrag traegt den Tag');
  const trotzdem = M.createBody({ ...form, agreementDate: '2026-08-15' }, [], { acknowledgeDuplicate: true }) as Required<Ergebnis>;
  ok(trotzdem.body.agreementDate === '2026-08-15' && trotzdem.body.acknowledgeDuplicate === true, '§9 „Create anyway" traegt denselben Tag wie der abgewiesene Versuch');
  ok(!M.EDIT_FIELDS.includes('agreementDate')
    && !('agreementDate' in ((M.editBody({ ...KOMMISSION, agreementDate: '2026-08-15' }, { agreedPrice: '560', agreementDate: '2026-01-01' }) as Required<Ergebnis>).body)),
    '§9 eine Aenderung traegt das Vereinbarungsdatum nie — es wird nur beim Erfassen gewaehlt');
  const zukunft = MBD.pickDate('2099-01-01', 'Agreement date', JETZT);
  ok(!zukunft.ok && zukunft.message === 'Agreement date cannot be in the future', '§9 ein Tag in der Zukunft ergibt keinen Auftrag');

  // Der Primary nimmt das Feld beim ANLEGEN an — aus seinem Quelltext gelesen.
  const erlaubt = /export function parseConsignmentCreate[\s\S]*?onlyKnownFields\(raw, \[([\s\S]*?)\]\);/.exec(src('src/core/bridge/commercial-commands.ts'))?.[1] ?? '';
  ok(/'agreementDate'/.test(erlaubt), '§9 `consignments.create` am Primary kennt `agreementDate`');

  const ui = src('src-tauri/src/sync/mobile_consignment_ui.js'), html = src('src-tauri/src/sync/mobile_consignment.html');
  ok(/<label>Agreement date<\/label>\s*<input id="cnAgreementDate" type="date" \/>/.test(html), '§9 die Maske hat das Feld „Agreement date"');
  ok(/cnNewIntake\(\)[\s\S]*?cnAgreementDate\('', true\)/.test(ui) && /feld\.value = waehlbar \? MobileBusinessDate\.todayIso\(\)/.test(ui)
    && /feld\.max = MobileBusinessDate\.latestBusinessDate\(\)/.test(ui), '§9 beim Erfassen heute vorbelegt, spaetester Tag morgen');
  ok(/MobileBusinessDate\.pickDate\(\$\('cnAgreementDate'\)\.value, 'Agreement date'\)/.test(ui) && /form\.agreementDate = vereinbart\.date/.test(ui)
    && /cnAgreementDate\(con \? con\.agreementDate : '', false\)/.test(ui) && /feld\.disabled = !waehlbar/.test(ui),
    '§9 gespeichert wird mit der gemeinsamen Regel; an einer bestehenden Kommission ist das Feld nur Auskunft');
}
group('§9 Vereinbarungsdatum');

for (const [name, n] of groups) console.log(`  ${name}: ${n}`);
if (fails.length > 0) {
  console.log(`\nFAIL — preg5 mobile consignment: ${PASS} passed, ${fails.length} failed`);
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
console.log(`\nPASS — preg5 mobile consignment: ${PASS} passed, 0 failed`);
console.log('PRE_G5_MOBILE_CONSIGNMENT_UNIT_PROVED');
