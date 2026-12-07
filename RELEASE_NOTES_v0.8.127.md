# LATAIF v0.8.127

This release completes the item details in the entry forms. **Installing the update deletes nothing and changes no item, invoice, offer, purchase, order, payment, booking or stock.** There is no new database table or column.

## The same item details everywhere

The expandable **details** of a line (chevron in front of the item) now look the same in every form:

- **New / Edit Invoice**, **New Purchase** (line source "Existing"), **New Order** (line source "Existing Product"), the **offer** page and the **New Offer** dialog.
- They show the item **photo**, **all item specs in full** (long values wrap onto the next line, they are no longer cut off with "…") and the item **description**.
- The details button is also there for an item that has **only a description** and no other specs.
- A description that is already part of the item name is **not shown twice**, the same rule as on the printed invoice.
- On the offer page and in the New Offer dialog, the details are **closed by default** and open per line with the new chevron. The specs that used to appear in small print under each offer line now appear in the opened details instead.
- Printed documents and PDFs (invoice, offer, receipt) are **unchanged**.

## Tests

- One outdated test check (the number of commands a second computer may send) was updated for the "Change payment method" command added in v0.8.123. The command is now checked by name, and no rule was relaxed.

## Notes

- Works the same on the main computer and on a second computer (PC2).
- Additional Costs on purchases and partial sale (PARTLY_SOLD) are not part of this release.
