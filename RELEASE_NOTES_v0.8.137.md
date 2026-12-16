# LATAIF v0.8.137

**Installing the update deletes no item, photo, invoice, payment, booking or stock.**

## Fixes

- **Saving on PC2 no longer fails with "this record changed since you opened it" when nothing changed.**
  - This affected orders, repairs, invoices, offers, returns and agent transfers after lines or payments were added on the Primary.
  - Example: a cost correction with "Claim back" on PC2 was rejected. It now saves, and the supplier claim and the bookings are recorded exactly once.
  - Protection against saving an outdated version stays as strict as before.
- **Inventory check with a filter:** saving now sends only the visible decisions. Hidden cards that were already decided are no longer rejected as "not in this inventory".
- **Consignment page:** while loading it shows "Loading…" instead of briefly showing "Consignment not found".

## Notes

- No new database tables or columns. No change to bookings, VAT or the NBR export.
- Update PC2 to 0.8.137 as well. Before updating PC2, check that it has no unsent changes.
