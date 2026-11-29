# LATAIF v0.8.114

The invoice now shows the item's full description and its current details. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.**

## Item details on the invoice

- **Description:** the item's Description is shown in full under the item name — on the invoice page, on the printed A5 invoice (its own line, wraps when long) and on the receipt. No description, no empty line.
- **Current details:** if you correct a sold item (name, description, size …), the invoice shows the corrected details — on screen and when printed again.
- **Exception — returned or sold again:** if the piece was returned from this invoice, or later sold again on another invoice, this older invoice keeps the details it had when it was sold. A change for the next customer never alters the earlier customer's invoice.

Unchanged: amounts, VAT, payments, bookings and closed VAT periods. Editing a sold item still asks for a reason and is recorded in the history.

**Database:** no change. No new field.

**Known limits:**
- **Second computer on v0.8.101:** it still shows invoices as before (no description line; prints the details as they were when the item was first changed).
- **Unchanged from v0.8.113:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
