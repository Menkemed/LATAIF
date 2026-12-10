# LATAIF v0.8.131

This release makes money and delete actions on the main computer all-or-nothing, makes every change reach the sync log, and stops forms from losing typed input. **Installing the update deletes nothing and changes no item, photo, invoice, payment, booking or stock.**

## Payments and deletions: all or nothing

These actions on the main computer now run as one transaction:

- deleting an invoice payment;
- recording or deleting an order deposit;
- paying out a refund for a return, which also approves the return and creates its credit note;
- deleting a credit note;
- deleting a draft invoice;
- deleting a repair;
- deleting a consignment.

If a required ledger booking fails in the middle of one of these actions, nothing is saved and the screen shows the error. Before, the document could change while the ledger booking was missing, and the screen still reported success. The same actions sent from the second computer were already protected.

## Sync log

The following changes are now written to the sync log; before, they were not:

- deleting a recurring expense template, and the change it makes to the expenses it created;
- the internal "Own Shop" customer;
- the internal "Repair Service" item;
- the sales and commission totals of an agent after a transfer is sold.

## Sync (in preparation for the second computer)

- Every change now carries a permanent identity. The sync server recognises a change it already has and confirms each change on its own.
- The main computer recognises its own changes when they come back from the server by that identity. A newer local state is never overwritten by an older copy of itself.
- Selling a consignment is saved in one step.

## Forms

- The item form, customer, supplier, order and consignment forms no longer drop input that was typed while the page was still loading.
- Switching to another item opens a fresh form.

## Notes

- The second computer (PC2) stays off until it is updated.
- Grouping of changes for sync (G1/G2) is not part of this release.
- Additional Costs on purchases and partial sale (PARTLY_SOLD) are not part of this release.
