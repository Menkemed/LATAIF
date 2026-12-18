# LATAIF v0.8.142

**Installing the update deletes no item, photo, invoice, payment, booking or stock.**

## Purchases

- **New Purchase — item details like the invoice:** every line (New Item, Variant of existing, Existing) has the same
  expandable Details area as an invoice line: photo, all filled-in attributes and the description. The short grey line under
  the product name is gone; product name and SKU stay visible.
- **Purchase Details — item photo:** each line shows the item photo next to the product name.

Display only — saving and bookings are unchanged.

## Notes

- No new database tables or columns. No change to accounting, VAT, card fees or the NBR export.
- Update the Primary first. PC2 keeps working with the older version; update PC2 to 0.8.142 afterwards
  (before updating, check that it has no unsent changes).
