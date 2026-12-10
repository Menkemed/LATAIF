# LATAIF v0.8.132

This release adds **Correct VAT** for invoices, asks for the tax type when an approval transfer becomes an invoice, and makes the remaining delete and transfer actions on the main computer all-or-nothing. **Installing the update deletes nothing and changes no item, photo, invoice, payment, booking or stock.**

## Correct VAT

- New action **Correct VAT** on the invoice page (admin only, a reason is required).
- Change the tax type of each invoice line: zero-rated, margin scheme or VAT 10 %. Mixed invoices are supported.
- Works for unpaid, partly paid and fully paid invoices, including final invoices.
- The gross amount, payments and payment methods, invoice number and date, stock and purchase cost stay the same. VAT, net revenue, profit and any open agent share are recalculated with the existing VAT rules.
- The ledger is corrected by reversing and re-posting the invoice. No credit note or debit note is created. The printout shows the corrected VAT split with the same number and date.
- Every correction is kept in the invoice history and the audit log (old and new tax type, VAT amount, user, time, reason).
- Not possible when: the invoice is cancelled, has a return or credit note, the agent share is already paid out or offset, the date is before the accounting start date, or the VAT quarter is already filed. Saving without a real change is refused.

## Create Invoice from an approval transfer

- The tax type is now chosen by hand for every line (zero-rated, margin scheme or VAT 10 %). Nothing is preselected, and the item's tax type is no longer taken over silently.
- The invoice cannot be created until every line has a tax type. This applies to single and combined invoices.

## Deletions and transfers: all or nothing

These actions on the main computer now run as one transaction:

- deleting a customer;
- deleting a debt or loan;
- deleting a gold payable;
- deleting an offer;
- deleting one or several items;
- marking an approval transfer as sold or returned.

If something fails in the middle of one of these actions, nothing is saved and the screen shows the error. The rules for what may be deleted are unchanged.

## Notes

- **The second computer (PC2) must be updated to this version before it is used again.** An older PC2 cannot create invoices from transfers (no tax type) and does not know Correct VAT. PC2 stays off until it is updated.
- Grouping of changes for sync (G1/G2) is not part of this release.
- Additional Costs on purchases and partial sale (PARTLY_SOLD) are not part of this release.
