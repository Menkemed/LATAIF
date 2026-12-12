# LATAIF v0.8.134

**Installing the update deletes no item, photo, invoice, payment, booking or stock.**

## Additional Costs & Item History

- **Where:** On an item, the new **Costs & History** section replaces the old "Repair History".
- **What you can do there:**
  - Add a cost to one or several items; it is split across the items you choose.
  - Link an existing expense.
  - Record work without a cost.
  - Remove a cost; its expense is reversed.
- **Who:** Admin and Manager. PC2 works through the Primary.
- **Repairs:** Own repairs from the accounting start date onwards are booked as expenses.

## Safer saving and synchronisation

- **No half-saved actions:** If an action cannot be recorded for synchronisation, it is stopped and nothing is saved. Before, it could be saved without a sync record.
- **Grouped actions:** An action that writes several records now reaches the server and the PC2 as one group. Each group carries a checksum. A damaged or incomplete group is never applied halfway.
- **Recovery:** All business tables that exist only on the Primary are now also kept in the server log, 76 tables in total. These include:
  - VAT filings and tax payments;
  - partner shares;
  - credits and refunds;
  - item costs;
  - model groups;
  - agent collections;
  - scrap-gold trades.

  On the first start after the update, the existing rows of these tables are sent to the server once.

## Faster

- **Finished photo jobs:** Records of photo jobs finished more than 30 days ago are cleaned up automatically, at most 500 per start. Photos and image files are never touched. The database file only gets smaller after "Compact".
- **Duplicate scan:** The scan in Settings now compares only new or changed items. The result is the same as before; a full scan still runs when needed.
- **Item list:** The item list loads without the photo-search data and is about twice as fast on the Primary. Photo search, duplicate checks, item details and the gallery are unchanged.

## Notes

- The second computer (PC2) must be updated to this version before it is used again.
- Known limitations are listed in `docs/ai/b2-sync-integritaet-audit.md` (§13–§15) and `docs/ai/performance-c1-c3.md`.
