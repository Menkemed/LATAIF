# LATAIF v0.8.130

This release makes the photo migration of older items work again and stops migrated photos from coming back. **Installing the update deletes nothing and changes no item, photo, invoice, payment, booking or stock.** There is no new database table or column.

## Photos: migration of older items

- **Storage maintenance can migrate the last older items again.** Five items still had a photo stored inside the item record. Migrating them stopped with a conflict, because the photo had been prepared at a different size before. The migration now takes over the earlier, finished photo as long as it is provably the same photo:
  - same image data,
  - same position,
  - same gallery entry,
  - current stored file readable.

  Otherwise it still stops and changes nothing.
- **Migrated photos no longer come back.** Before, the main computer could receive an older copy of its own item records from the sync server and write the old embedded photo back. Now an embedded photo arriving through sync is ignored for an item whose photos are already in the gallery; all other fields of that change are still applied. Items without a gallery work as before.
- Clearing the old photo field is now sent through sync like every other change.

## Notes

- After installing, the five items are migrated with **Settings → Storage maintenance** (dry run first, then apply), as a separate step.
- The second computer (PC2) stays off until it is updated.
- Additional Costs on purchases and partial sale (PARTLY_SOLD) are not part of this release.
