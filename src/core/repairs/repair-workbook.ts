// ════════════════════════════════════════════════════════════════════════════
// REPAIR-EXCEL (Owner 02.12.2026, v0.8.120) — die Reparaturliste als .xlsx, genau so gefiltert und sortiert wie
// auf dem Bildschirm (die Seite gibt die fertige Liste herein; alle Treffer, nicht nur das Sichtbare).
//
//   Spalten: No. · Image · Description · Issue · Price (BHD); am Ende die Gesamtsumme der Preise.
//   • Image: das echte Foto der Reparatur (sonst das des verknüpften eigenen Artikels), einheitliche Kiste,
//     Seitenverhältnis bleibt (keine Verzerrung), mittig.
//   • Description: alle vorhandenen Artikelangaben in EINER Zelle, Zeile für Zeile — keine leere Zeile,
//     keine Angabe doppelt.
//   • Issue: das gemeldete Problem (und die Diagnose, falls eine andere dasteht).
//   • Price: der Reparaturpreis an den Kunden (chargeToCustomer) in BHD.
//
// Rein und ohne DB/React (unter node getestet: test/repairs/repair-excel.test.ts). Nur lesend; ein nicht
// lesbares Bild lässt nur das Bild weg.
// ════════════════════════════════════════════════════════════════════════════
import ExcelJS from 'exceljs';
import type { Category, CategoryAttribute, Product, Repair } from '@/core/models/types';
import type { ExportImageExt } from '@/core/media/product-image-export-core';
import { repairItemDisplayName } from '@/core/products/display-name';
import { repairHoverFields } from '@/core/repairs/repair-hover';
import { stonesSummary } from '@/core/products/stones';
import { styleHeaderRow, styleTotalRow } from '@/core/media/collection-workbook';

export type RepairExcelRow = Pick<Repair, 'id' | 'repairNumber' | 'issueDescription'> & Partial<Pick<Repair,
  'repairScope' | 'productId' | 'itemCategoryId' | 'itemAttributes' | 'itemBrand' | 'itemModel' | 'itemReference' |
  'itemSerial' | 'itemDescription' | 'diagnosis' | 'chargeToCustomer' | 'images'>>;

export interface RepairExcelImage {
  bytes: Uint8Array;
  extension: ExportImageExt;
  /** Pixelmaße, falls bekannt (sonst aus dem Dateikopf gelesen). */
  width?: number;
  height?: number;
}

export interface RepairWorkbookDeps {
  categories: readonly Category[];
  products: readonly Pick<Product, 'id' | 'sku' | 'brand' | 'name'>[];
  resolveImage: (repair: RepairExcelRow) => Promise<RepairExcelImage | null>;
}

const MONEY = '#,##0.000';
/** Die Bildkiste in Pixeln — jedes Bild passt hinein, ohne verzerrt zu werden. */
export const IMAGE_BOX = 110;
const IMAGE_COL_WIDTH = 18;     // Zeichen ≈ 18·7+5 = 131 px
const DESC_COL_WIDTH = 52;
const ISSUE_COL_WIDTH = 40;
const LINE_PT = 15;

const clean = (v: unknown): string => String(v ?? '').replace(/\s+/g, ' ').trim();
const norm = (v: string): string => v.toLowerCase().replace(/[\s·,;:/\-_.]+/g, ' ').trim();

function attrText(a: CategoryAttribute, v: unknown): string {
  if (v === undefined || v === null || v === '') return '';
  if (a.type === 'stones') return clean(stonesSummary(v));
  if (a.type === 'boolean') return v ? 'Yes' : '';
  if (Array.isArray(v)) return clean(v.filter((x) => x !== null && x !== undefined && x !== '').join(', '));
  if (a.type === 'number') {
    const n = typeof v === 'number' ? v : parseFloat(String(v));
    if (!Number.isFinite(n)) return '';
    return a.unit ? `${n} ${a.unit}` : String(n);
  }
  return clean(v);
}

/** Merkmale, die schon in Marke/Modell/Referenz/Seriennummer stehen. */
const SCHON_OBEN = new Set(['brand', 'model', 'model_name', 'reference', 'reference_number', 'model_number', 'serial', 'serial_number']);

/** Alle Artikelangaben einer Reparatur, Zeile für Zeile — ohne Leerzeilen und ohne Dopplungen. */
export function repairExcelDescription(r: RepairExcelRow, deps: Pick<RepairWorkbookDeps, 'categories' | 'products'>): string {
  const zeilen: string[] = [];
  const gesehen: string[] = [];
  const neu = (wert: string): boolean => {
    const n = norm(wert);
    if (!n) return false;
    if (gesehen.some((g) => g === n || (` ${g} `).includes(` ${n} `))) return false;
    gesehen.push(n);
    return true;
  };
  const zeile = (teile: string[]): void => {
    const t = teile.map(clean).filter(Boolean);
    if (t.length) zeilen.push(t.join(' · '));
  };

  const product = r.productId ? deps.products.find((p) => p.id === r.productId) : undefined;
  const titel = clean(repairItemDisplayName(r)) || clean([product?.brand, product?.name].filter(Boolean).join(' '));
  if (titel && neu(titel)) zeile([titel]);
  const f = repairHoverFields(r);
  const kennung: string[] = [];
  if (f.reference && neu(f.reference)) kennung.push(`Ref: ${f.reference}`);
  if (f.serial && neu(f.serial)) kennung.push(`Serial: ${f.serial}`);
  if (product?.sku && neu(product.sku)) kennung.push(`SKU: ${product.sku}`);
  zeile(kennung);

  const cat = r.itemCategoryId ? deps.categories.find((c) => c.id === r.itemCategoryId) : undefined;
  const attrs = (r.itemAttributes ?? {}) as Record<string, unknown>;
  const merkmale: string[] = [];
  if (cat) {
    for (const a of cat.attributes || []) {
      if (SCHON_OBEN.has(a.key)) continue;
      const t = attrText(a, attrs[a.key]);
      if (t && neu(t)) merkmale.push(a.type === 'boolean' ? a.label : `${a.label}: ${t}`);
    }
  }
  zeile(merkmale);

  for (const z of String(r.itemDescription ?? '').split(/\r?\n/)) {
    const t = clean(z);
    if (t && neu(t)) zeilen.push(t);
  }
  return zeilen.join('\n');
}

/** Das gemeldete Problem; eine abweichende Diagnose als eigene Zeile. */
export function repairExcelIssue(r: Pick<RepairExcelRow, 'issueDescription' | 'diagnosis'>): string {
  const issue = String(r.issueDescription ?? '').split(/\r?\n/).map(clean).filter(Boolean);
  const diag = clean(r.diagnosis);
  if (diag && !issue.some((z) => norm(z) === norm(diag))) issue.push(`Diagnosis: ${diag}`);
  return issue.join('\n');
}

/** Der Reparaturpreis an den Kunden in BHD; ohne Preis (z. B. eigene Ware) leer. */
export function repairExcelPrice(r: Pick<RepairExcelRow, 'chargeToCustomer'>): number | null {
  const n = Number(r.chargeToCustomer);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) / 1000 : null;
}

/** Pixelmaße aus dem Kopf einer PNG- oder JPEG-Datei; null, wenn unlesbar. */
export function imagePixelSize(bytes: Uint8Array): { width: number; height: number } | null {
  const b = bytes;
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const w = (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0;
    const h = (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0;
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      const len = b[i + 2] << 8 | b[i + 3];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const h = b[i + 5] << 8 | b[i + 6];
        const w = b[i + 7] << 8 | b[i + 8];
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      if (len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}

/** Ein Bild in die Kiste einpassen: längste Kante = Kiste, Seitenverhältnis bleibt. */
export function fitImage(width: number, height: number, box = IMAGE_BOX): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: box, height: box };
  const s = box / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}

/** Geschätzte Zeilenzahl einer umbrochenen Zelle (für die Zeilenhöhe). */
function wrappedLines(text: string, colWidth: number): number {
  const perLine = Math.max(8, Math.floor(colWidth * 1.1));
  return text.split('\n').reduce((n, z) => n + Math.max(1, Math.ceil(z.length / perLine)), 0);
}

/** Die Mappe der gefilterten Reparaturen (Reihenfolge wie hereingegeben) als .xlsx-Bytes. */
export async function buildRepairWorkbookBuffer(rows: readonly RepairExcelRow[], deps: RepairWorkbookDeps): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'LATAIF';
  wb.created = new Date();
  const ws = wb.addWorksheet('Repairs');
  ws.columns = [
    { header: 'No.', key: 'no', width: 18 },
    { header: 'Image', key: 'image', width: IMAGE_COL_WIDTH },
    { header: 'Description', key: 'desc', width: DESC_COL_WIDTH },
    { header: 'Issue', key: 'issue', width: ISSUE_COL_WIDTH },
    { header: 'Price (BHD)', key: 'price', width: 15, style: { numFmt: MONEY } },
  ];
  styleHeaderRow(ws.getRow(1));

  const colPx = IMAGE_COL_WIDTH * 7 + 5;
  const boxPt = Math.ceil((IMAGE_BOX + 12) * 72 / 96);
  let total = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const desc = repairExcelDescription(r, deps);
    const issue = repairExcelIssue(r);
    const price = repairExcelPrice(r);
    if (price !== null) total += price;
    const row = ws.addRow({ no: r.repairNumber || '', image: '', desc, issue, price: price ?? '' });
    const textPt = Math.max(wrappedLines(desc, DESC_COL_WIDTH), wrappedLines(issue, ISSUE_COL_WIDTH)) * LINE_PT + 8;
    row.height = Math.max(boxPt, textPt);
    row.eachCell({ includeEmpty: true }, (cell) => { cell.alignment = { vertical: 'middle', wrapText: true }; });
    row.getCell('price').alignment = { vertical: 'middle', horizontal: 'right' };
    row.getCell('no').font = { name: 'Consolas', size: 10 };

    try {
      const img = await deps.resolveImage(r);
      if (!img || !img.bytes?.length) continue;
      const size = img.width && img.height ? { width: img.width, height: img.height } : imagePixelSize(img.bytes);
      const fit = fitImage(size?.width ?? IMAGE_BOX, size?.height ?? IMAGE_BOX);
      const rowPx = row.height * 96 / 72;
      const id = wb.addImage({ buffer: img.bytes as unknown as ArrayBuffer, extension: img.extension });
      ws.addImage(id, {
        tl: { col: 1 + Math.max(0, (colPx - fit.width) / 2) / colPx, row: i + 1 + Math.max(0, (rowPx - fit.height) / 2) / rowPx },
        ext: fit,
        editAs: 'oneCell',
      });
    } catch {
      console.warn('[Repair-Excel] image embed skipped for repair', r.id);
    }
  }

  const sum = ws.addRow({ no: 'TOTAL', desc: `${rows.length} repair${rows.length === 1 ? '' : 's'}`, price: Math.round(total * 1000) / 1000 });
  styleTotalRow(sum);
  sum.getCell('price').numFmt = MONEY;
  sum.getCell('price').alignment = { vertical: 'middle', horizontal: 'right' };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1' };
  return wb.xlsx.writeBuffer();
}
