# LATAIF v0.8.122

Choose the sale date and the invoice date of an agent sale, and correct the sale date afterwards while keeping the invoice number. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.**

## Agent sale: sale date and invoice date

- **Record Sale** (on the transfer and in the transfer list) has a **SALE DATE** field, preset with today. It cannot be in the future, before the transfer date, before the accounting opening date, or in a VAT quarter that has been filed or paid.
- **Create Invoice** (on the transfer and in the transfer list) has an **INVOICE DATE** field, preset with the sale day. It cannot be before the sale day or in the future, and the same period rules apply. It is not available for a combined invoice of several transfers.
- When an earlier invoice date is chosen, the agent's receivable from the sale is reversed **on the invoice day**, not today. This applies to "Agent collected" and to "I collected from customer". The agent share of "I collected" is booked on the invoice day.
- Without a chosen date everything works as before (today).

## Agent sale: "Correct sale date"

- On a sold transfer, **Correct sale date** (main computer only) moves the sale to another day. A reason is required.
  - If the transfer already has an invoice, the invoice keeps its **number**. Its date moves to the new day and its due date moves by the same number of days.
  - The sale, the invoice and the agent share are reversed on their original days and booked again on the new day, with the same amounts, VAT and cost.
- It is refused, and nothing is changed, when:
  - the invoice has a payment, a return or a credit note, or is a final invoice;
  - the invoice combines several transfers;
  - the agent has already paid on the settlement, or the agent share has already been paid or offset, fully or in part;
  - the old or the new day is before the accounting opening date or in a VAT quarter that has been filed or paid.
- Every correction is recorded in the audit history.

**Database:** no change.

**Accounting, VAT and bookings:** unchanged for everything except the new date choices and the sale-date correction described above.

**Known limits:**
- **Second computer on v0.8.101:** has no SALE DATE and INVOICE DATE fields (it records sale and invoice with today's date, as before) and does not show "Correct sale date". It sees the corrected dates after syncing. Use the main computer for these steps.
- **Unchanged from v0.8.121:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
