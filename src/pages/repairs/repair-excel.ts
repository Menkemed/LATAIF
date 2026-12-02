// Repair-Excel aus der Seite heraus: das Foto je Reparatur holen (Primary und PC2), Kategorie-Definitionen, Datei
// speichern. Der Aufbau der Mappe steht in core/repairs/repair-workbook.ts (unter node getestet).
//
// Foto, wie die Hover-Karte der Liste: das Titelbild der Reparatur (CAS-Medienspeicher), sonst die alte Daten-URL
// der Spalte, sonst — bei eigener Ware — das Hauptbild des verknüpften Artikels.
//   Primary → lokale Verknüpfung → geprüfter Rohweg (media_read_verified_raw)
//   PC2     → `repairs.get` nennt den Schlüssel → `/api/media` mit Ausweis; Artikelbild über `products.get`
// Danach verkleinert (längste Kante 360 px, JPEG): scharf in der Zelle, die Datei bleibt klein. Nur lesend.
import type { Category, Product, Repair } from '@/core/models/types';
import { buildRepairWorkbookBuffer, type RepairExcelImage } from '@/core/repairs/repair-workbook';
import { pickRepairCover } from '@/core/repairs/repair-hover';
import { readsFromPrimary } from '@/core/data/primary-source';
import { decodeImageDataUrl, atobToBytes, extFromMime } from '@/core/media/product-image-export-core';
import { exportFile } from '@/core/utils/export-file';
import { todayIso } from '@/core/utils/business-date';
import { categoryDefinitionsForExport } from '@/stores/productStore';
import { currentBranchId } from '@/core/db/helpers';
import { sessionTenantId } from '@/core/data/shared-read';

const THUMB_PX = 360;

/** Bytes → verkleinertes JPEG mit Maßen; geht das nicht, das Original (Maße aus dem Dateikopf). */
async function shrink(bytes: Uint8Array, mime: string): Promise<RepairExcelImage | null> {
  const ext = extFromMime(mime) ?? (mime === 'image/webp' ? null : 'jpeg');
  try {
    const bmp = await createImageBitmap(new Blob([bytes as unknown as BlobPart], { type: mime || 'image/jpeg' }));
    const s = Math.min(1, THUMB_PX / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    const blob: Blob | null = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
    if (!blob) throw new Error('no blob');
    return { bytes: new Uint8Array(await blob.arrayBuffer()), extension: 'jpeg', width: w, height: h };
  } catch {
    return ext ? { bytes: new Uint8Array(bytes), extension: ext } : null;
  }
}

async function fromDataUrl(src: string | undefined): Promise<RepairExcelImage | null> {
  const d = decodeImageDataUrl(src, atobToBytes);
  return d ? shrink(d.bytes, d.extension === 'png' ? 'image/png' : 'image/jpeg') : null;
}

async function localRepairCover(repairId: string): Promise<RepairExcelImage | null> {
  const [{ repairPhotoRefs }, { OriginalMediaTransport }] = await Promise.all([
    import('@/core/repairs/repair-media'), import('@/core/media/gateway'),
  ]);
  const ref = pickRepairCover(repairPhotoRefs(repairId));
  if (!ref) return null;
  const bytes = await new OriginalMediaTransport().readVerifiedRaw({ tenantScope: ref.main.storageKey.split('/')[0], hash: ref.main.hash, extension: ref.main.extension });
  return shrink(bytes as Uint8Array, ref.main.mimeType || 'image/jpeg');
}

async function localProductImage(product: Product): Promise<RepairExcelImage | null> {
  const { resolvePrimaryImageForExport } = await import('@/core/media/product-image-export');
  let scope: { tenantId: string | undefined; branchId: string | undefined } = { tenantId: undefined, branchId: undefined };
  try { const b = currentBranchId(); scope = { branchId: b || undefined, tenantId: sessionTenantId(b || undefined) }; } catch { /* nur Altspalte */ }
  const img = await resolvePrimaryImageForExport(product, scope);
  return img ? shrink(img.bytes, img.extension === 'png' ? 'image/png' : 'image/jpeg') : null;
}

async function remoteMedia(key: string): Promise<RepairExcelImage | null> {
  const { clientConfig } = await import('@/core/bridge/client-mode');
  const c = clientConfig();
  if (!c?.token) return null;
  const res = await fetch(`${c.serverUrl}/api/media?key=${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${c.token}` } });
  if (!res.ok) return null;
  const blob = await res.blob();
  return shrink(new Uint8Array(await blob.arrayBuffer()), blob.type || 'image/jpeg');
}

async function remoteRepairImage(repair: Repair, product?: Product): Promise<RepairExcelImage | null> {
  const { remoteRead } = await import('@/core/bridge/remote-read');
  const d = await remoteRead<{ mediaKeys?: string[]; images?: string[] }>('repairs.get', { id: repair.id });
  const key = (d.mediaKeys ?? [])[0];
  if (key) return remoteMedia(key);
  const alt = await fromDataUrl((d.images ?? [])[0]);
  if (alt || !product) return alt;
  const p = await remoteRead<{ mediaKeys?: string[]; images?: string[] }>('products.get', { id: product.id });
  const pk = (p.mediaKeys ?? [])[0];
  return pk ? remoteMedia(pk) : fromDataUrl((p.images ?? [])[0]);
}

/** Das Foto einer Reparatur für die Excel-Zelle — nie ein Fehler: ohne lesbares Bild bleibt die Zelle leer. */
export async function repairExcelImage(repair: Repair, product?: Product): Promise<RepairExcelImage | null> {
  try {
    if (readsFromPrimary()) return await remoteRepairImage(repair, product);
    return (await localRepairCover(repair.id))
      ?? (await fromDataUrl(repair.images?.[0]))
      ?? (product ? await localProductImage(product) : null);
  } catch {
    return null;
  }
}

/** Die gefilterte, sortierte Liste der Seite als Excel-Datei. */
export async function exportRepairsToExcel(repairs: readonly Repair[], products: readonly Product[], categories: readonly Category[]): Promise<void> {
  const defs = categoryDefinitionsForExport();
  const productOf = new Map(products.map((p) => [p.id, p]));
  const buffer = await buildRepairWorkbookBuffer(repairs, {
    categories: defs.length ? defs : categories,
    products,
    resolveImage: (r) => repairExcelImage(r as Repair, r.productId ? productOf.get(r.productId) : undefined),
  });
  await exportFile(`LATAIF_Repairs_${todayIso()}.xlsx`, new Uint8Array(buffer), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}
