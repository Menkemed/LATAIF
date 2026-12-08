# LATAIF v0.8.129

This release lets you crop repair photos before they are saved. **Installing the update deletes nothing and changes no repair, photo, item, invoice, payment, booking or stock.** There is no new database table or column.

## Repairs: crop photos

- **New Repair and Edit Repair:** When you add a photo (file, drag and drop, or camera), a "Crop photo" window opens first.
  - Zoom with the mouse wheel or the slider, and drag to move the photo.
  - Formats: Square (default), Portrait 3:4, or Original ratio.
  - "Saved as" shows exactly the part that will be saved.
  - **Apply** saves only that part. **Without cropping** keeps the whole photo. **×** or **Esc** cancels: the photo is not added, and the New Repair window stays open.
- Every photo already on a repair has a small crop button. The photo is replaced only when you click **Save**. **Cancel** while editing now also shows the saved photos again; before, a replaced photo stayed visible until the page was reloaded.
- Only the cropped part is saved; the original is not kept as well. Photos are compressed exactly as before, with the same size limits per category.
- Camera photos are cropped from the full camera picture.
- Cropping is only available on repairs. All other photo fields are unchanged.

## Notes

- Works the same on the main computer and on a second computer (PC2).
- Additional Costs on purchases and partial sale (PARTLY_SOLD) are not part of this release.
