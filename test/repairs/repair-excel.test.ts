// ═════════════════════════════════════════════════════════════════════
// REPAIR-EXCEL (Owner 02.12.2026, v0.8.120) — Export Excel in der Repair List.
//   Spalten No. · Image · Description · Issue · Price (BHD), Gesamtsumme; Bild eingebettet, unverzerrt;
//   Description ohne Leerzeilen/Dopplungen; genau die gefilterte, sortierte Liste; Primary und PC2.
// Run: node test/repairs/repair-excel.test.ts
// ═════════════════════════════════════════════════════════════════════
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
import { deflateSync } from 'node:zlib';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier.startsWith('@/')) {
      const p = resolvePath(repo, 'src', specifier.slice(2));
      return { url: pathToFileURL(existsSync(p) ? p : p + '.ts').href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && context.parentURL) {
      const p = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(p) && existsSync(p + '.ts')) return { url: pathToFileURL(p + '.ts').href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
} as never);

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const src = (f: string) => readFileSync(resolvePath(repo, f), 'utf8');

const RW = await import('../../src/core/repairs/repair-workbook.ts');
const ExcelJS = (await import('exceljs')).default;

function png(w: number, h: number): Uint8Array {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 120);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

const cat = { id: 'cat-w', name: 'Watches', attributes: [
  { key: 'reference_number', label: 'Reference', type: 'text' },
  { key: 'material', label: 'Material', type: 'select' },
  { key: 'size', label: 'Case Size', type: 'number', unit: 'mm' },
  { key: 'brand', label: 'Brand', type: 'text' },
  { key: 'dial', label: 'Dial', type: 'text' },
  { key: 'box', label: 'Box', type: 'boolean' },
  { key: 'empty', label: 'Empty', type: 'text' },
] } as never;

const r1 = { id: 'r1', repairNumber: 'REP-2026-000101', repairScope: 'CUSTOMER', itemCategoryId: 'cat-w',
  itemBrand: 'Rolex', itemModel: 'Datejust', itemReference: '126334', itemSerial: 'S9X1',
  itemAttributes: { reference_number: '126334', material: 'Steel', size: 41, brand: 'Rolex', dial: 'steel', box: true, empty: '' },
  itemDescription: 'Blue dial\n\n  Jubilee bracelet  \nBlue dial', issueDescription: 'Crown loose\n\nNot winding', diagnosis: 'Crown tube worn', chargeToCustomer: 45.5 };
const r2 = { id: 'r2', repairNumber: 'REP-2026-000102', repairScope: 'OWN', productId: 'p-own', issueDescription: 'Polish', chargeToCustomer: undefined };
const r3 = { id: 'r3', repairNumber: 'REP-2026-000103', repairScope: 'CUSTOMER', itemBrand: 'Cartier', issueDescription: 'Battery', diagnosis: 'battery', chargeToCustomer: 12.25 };
const products = [{ id: 'p-own', sku: 'RLX-WCH-007', brand: 'Rolex', name: 'Submariner' }];
const deps = { categories: [cat], products };

// 1 — Description
const d1 = RW.repairExcelDescription(r1 as never, deps as never);
ok(d1.split('\n')[0] === 'Rolex Datejust', `1 erste Zeile: Marke + Modell (${JSON.stringify(d1)})`);
ok(/Ref: 126334/.test(d1) && /Serial: S9X1/.test(d1), '2 Referenz und Seriennummer');
ok(/Material: Steel/.test(d1) && /Case Size: 41 mm/.test(d1) && /\bBox\b/.test(d1), '3 Kategorie-Merkmale mit Bezeichnung und Einheit');
ok((d1.match(/126334/g) || []).length === 1 && (d1.match(/Rolex/g) || []).length === 1 && !/Dial: steel/i.test(d1) && (d1.match(/Blue dial/g) || []).length === 1,
  '4 keine doppelten Angaben (Referenz, Marke, gleicher Wert, wiederholte Beschreibung)');
ok(!/\n\s*\n/.test(d1) && !/^\s|\s$/.test(d1) && !/Empty/.test(d1), '5 keine leeren Zeilen, keine leeren Felder');
ok(/Jubilee bracelet/.test(d1), '6 freie Artikelbeschreibung übernommen');
const d2 = RW.repairExcelDescription(r2 as never, deps as never);
ok(d2 === 'Rolex Submariner\nSKU: RLX-WCH-007', `7 eigene Ware: Name und SKU des verknüpften Artikels (${JSON.stringify(d2)})`);

// 8 — Issue / Price
ok(RW.repairExcelIssue(r1 as never) === 'Crown loose\nNot winding\nDiagnosis: Crown tube worn', '8 Issue ohne Leerzeile, abweichende Diagnose als eigene Zeile');
ok(RW.repairExcelIssue(r3 as never) === 'Battery', '9 gleiche Diagnose nicht doppelt');
ok(RW.repairExcelPrice(r1 as never) === 45.5 && RW.repairExcelPrice(r2 as never) === null, '10 Preis = Kundenpreis, eigene Ware ohne Preis');

// 11 — Bildmaße / Einpassen
ok(JSON.stringify(RW.imagePixelSize(png(300, 150))) === '{"width":300,"height":150}', '11 PNG-Maße aus dem Dateikopf');
const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x03, 0, 0, 0, 0, 0, 0]);
ok(JSON.stringify(RW.imagePixelSize(jpg)) === '{"width":200,"height":100}', '12 JPEG-Maße aus dem SOF-Kopf');
const f1 = RW.fitImage(300, 150), f2 = RW.fitImage(150, 300);
ok(f1.width === RW.IMAGE_BOX && f1.height === RW.IMAGE_BOX / 2 && f2.height === RW.IMAGE_BOX && f2.width === RW.IMAGE_BOX / 2, '13 einheitliche Kiste, Seitenverhältnis bleibt');

// 14 — Mappe
const bilder: Record<string, Uint8Array> = { r1: png(300, 150), r2: png(120, 240) };
const angefragt: string[] = [];
const buf = await RW.buildRepairWorkbookBuffer([r3, r1, r2] as never, {
  ...deps,
  resolveImage: async (r: { id: string }) => { angefragt.push(r.id); if (r.id === 'r3') throw new Error('kaputt'); return bilder[r.id] ? { bytes: bilder[r.id], extension: 'png' as const } : null; },
} as never);
const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as ArrayBuffer);
const ws = wb.getWorksheet('Repairs')!;
ok(ws && JSON.stringify((ws.getRow(1).values as unknown[]).slice(1)) === JSON.stringify(['No.', 'Image', 'Description', 'Issue', 'Price (BHD)']), '14 Spalten No. · Image · Description · Issue · Price (BHD)');
ok(['REP-2026-000103', 'REP-2026-000101', 'REP-2026-000102'].every((n, i) => ws.getRow(i + 2).getCell(1).value === n), '15 Reihenfolge wie hereingegeben (Sortierung der Liste)');
ok(JSON.stringify(angefragt) === '["r3","r1","r2"]', '16 je Reparatur genau ein Bild angefragt');
ok(ws.getRow(3).getCell(3).value === d1 && ws.getRow(3).getCell(4).value === 'Crown loose\nNot winding\nDiagnosis: Crown tube worn', '17 Description und Issue in ihren Zellen');
ok(ws.getRow(3).getCell(3).alignment?.wrapText === true && ws.getRow(3).getCell(4).alignment?.wrapText === true, '18 Textumbruch');
ok(ws.getRow(2).getCell(5).value === 12.25 && ws.getRow(3).getCell(5).value === 45.5 && (ws.getRow(4).getCell(5).value ?? '') === '', '19 Preise; eigene Ware leer');
ok(ws.getRow(5).getCell(1).value === 'TOTAL' && ws.getRow(5).getCell(5).value === 57.75 && ws.getColumn(5).numFmt === '#,##0.000', '20 Gesamtsumme 57,750 BHD am Ende, Format BHD');
const hoehen = [2, 3, 4].map((i) => ws.getRow(i).height);
const lang = await RW.buildRepairWorkbookBuffer([{ ...r1, itemDescription: Array.from({ length: 9 }, (_, i) => `Detail line ${i + 1}`).join('\n') }] as never, { ...deps, resolveImage: async () => null } as never);
const wbL = new ExcelJS.Workbook(); await wbL.xlsx.load(lang as ArrayBuffer);
const hLang = wbL.getWorksheet('Repairs')!.getRow(2).height;
ok(hoehen.every((h) => h >= Math.ceil((RW.IMAGE_BOX + 12) * 72 / 96)) && hLang >= 12 * 15 && hLang > hoehen[1], `21 Zeilenhöhe: Bild passt immer, langer Text bekommt mehr Höhe (${hoehen} / ${hLang})`);
const imgs = ws.getImages();
ok(imgs.length === 2, `22 Bilder eingebettet; unlesbares Bild lässt nur das Bild weg (${imgs.length})`);
const exts = imgs.map((im) => (im.range as unknown as { ext: { width: number; height: number } }).ext);
ok(exts.some((e) => e.width === RW.IMAGE_BOX && e.height === RW.IMAGE_BOX / 2) && exts.some((e) => e.width === RW.IMAGE_BOX / 2 && e.height === RW.IMAGE_BOX), `23 Bilder unverzerrt in der Kiste (${JSON.stringify(exts)})`);
ok(imgs.every((im) => { const tl = (im.range as unknown as { tl: { nativeCol: number } }).tl; return tl.nativeCol === 1; }), '24 Bilder in der Spalte Image');
ok(ws.views?.[0]?.state === 'frozen', '25 Kopfzeile fixiert');

// 26 — Seite: Knopf exportiert die gefilterte Liste; Bildweg Primary + PC2; nichts geschrieben
const list = src('src/pages/repairs/RepairList.tsx');
ok(/data-repair-export-excel/.test(list) && /exportRepairsToExcel\(filtered, products, categories\)/.test(list), '26 Knopf „Export Excel“ exportiert genau `filtered` (Suche, Filter, Sortierung, alle Treffer)');
const page = src('src/pages/repairs/repair-excel.ts');
ok(/readsFromPrimary\(\)/.test(page) && /'repairs\.get'/.test(page) && /\/api\/media\?key=/.test(page) && /'products\.get'/.test(page), '27 PC2: Foto über repairs.get / products.get und /api/media');
ok(/repairPhotoRefs\(repairId\)/.test(page) && /readVerifiedRaw\(/.test(page) && /resolvePrimaryImageForExport/.test(page), '28 Primary: CAS-Medienspeicher (geprüfter Rohweg), Artikelbild über den bestehenden Export-Resolver');
ok(!/remoteWrite|runPrimaryWrite|execute\(|INSERT|UPDATE /.test(page + src('src/core/repairs/repair-workbook.ts')), '29 nur lesend');

console.log(`\nrepair-excel: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
