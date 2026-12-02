# LATAIF v0.8.120

One item search everywhere, and an Excel export for the Repair List. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.**

## One item search in every item picker

- The search you know from **Purchase → Add variant** now works in every field where you pick an item: Invoice, Order, Purchase (create and edit), Repair (own item), order line edit, Offers, Production, consignment invoice lines and the agent transfer list. **Collections** and the **Group items** dialog search the same way.
- You can type the words in any order: *Cartier Love WG* and *WG love cartier* find the same items.
- The search covers the item's displayed name, brand, name, SKU, condition and all item details, plus the short karat forms (for example *18K WG* or just *WG*).
- Typing the full text as one piece still works as before.
- The search runs only on screen. Nothing is stored and nothing changes in your data.

## Repair List: Export Excel

- New button **Export Excel** in the Repair List.
- The file contains exactly the repairs the list currently shows, in the same order: all active filters, the search text, the date range and the sort order are respected.
- Columns:
  - **No.**: the repair number.
  - **Image**: the real item photo, embedded in the file. All photos get the same box size and keep their proportions (no stretching). If a repair has no photo of its own, the photo of the linked own item is used.
  - **Description**: all item description fields in one cell (item name, reference, serial, SKU, item details and the description text), without repeated values or empty lines.
  - **Issue**: the reported problem; a different diagnosis is added as its own line.
  - **Price**: the repair price for the customer in BHD (empty if none is set).
- A **TOTAL** row sums up the prices.
- Photos are taken from the existing photo store and reduced in size for the file. Nothing is changed or stored.
- Works on the main computer and on a second computer with v0.8.120.

**Database:** no change. No new field.

**Accounting, VAT and bookings:** unchanged.

**Known limits:**
- **Second computer on v0.8.101:** works as before, but has neither the new search nor the Repair List Excel button. Both need v0.8.120 there as well.
- **Unchanged from v0.8.119:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
