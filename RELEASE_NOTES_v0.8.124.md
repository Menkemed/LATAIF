# LATAIF v0.8.124

This release corrects how invoices and agents are shown, and adds two payment corrections: the repayment to the supplier when a purchase return is cancelled, and **Correct Transfer** for internal transfers. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.**

## Invoices

- **One status everywhere:** an issued invoice shows **Unpaid**, **Partially Paid** or **Paid** depending on what was actually paid. This applies to the invoice list, the invoice, the item page and the employee page. Before, the item and employee pages showed "Partially Paid" even when nothing was paid.
- **PDF title follows the payment:**
  - nothing paid: **UNPAID INVOICE**;
  - partly paid: **ADVANCE PAYMENT INVOICE**;
  - fully paid: **TAX INVOICE**.

  Draft, cancelled and returned invoices keep their titles.
- **Invoice list filters:** All | Open | Draft | Unpaid | Partial | Paid | Returned | Cancelled.
  - **All** hides cancelled invoices. They are under **Cancelled**.
  - A cancelled invoice shows "—" as remaining amount.
- **Delete:**
  - Only a **draft** can be deleted. An issued invoice stays on record; cancel it instead.
  - A draft cannot be deleted if it has a payment, a booking, or any linked record (approval transfer, repair, consignment, return, credit note, refund, order deposit, partner movement, gold settlement, cost correction, edit history or card fee).
  - A draft made from an offer can be deleted. The offer goes back to "sent".
  - Invoice numbers are never reused.

## Agents

- **Agent figures come from one calculation**: the Approvals tile, agent page, settlement statement, approval print and Excel.
- For **"I collected from customer"**:
  - the customer's invoice is no longer counted as money the agent owes;
  - **Agent Receivable** stays 0 and **Agent Payable** shows the agent's open share.
  - Example: given 130, sold 250, payable 60, customer receivable 250.
- **Total Sold** is the real sale price.
- This was a display error only. Bookings were correct and are unchanged.

## Purchase return cancelled: repayment to the supplier

- When you cancel a purchase return ("Reversed", money repaid), you can now choose **how you repaid the supplier**: Cash, Bank or Benefit. The method of the original refund is pre-selected.
- The original refund stays as it was received. The repayment is recorded separately, with its own ID, method, date and reference.
- Stock, VAT, the supplier balance and the purchase are back to where they were before the return.
- The repayment has a **Change method** button in Banking, which corrects it on its original day.
- Purchase returns cancelled before this version are shown as before.

## Banking: Correct Transfer

- An internal transfer (Cash ↔ Bank ↔ Benefit) has a **Correct Transfer** button. You can correct **From** and **To**; both must be different.
- Amount, date, note and ID stay. The old booking is reversed and the corrected booking is made **on the original transfer day**, for both accounts at once. No money is counted twice.

## Rules for both corrections

- **Admin** only. A reason is required, and every correction is recorded in the audit history.
- Both work on the main computer and on an updated second computer.
- Refused, with nothing changed, when:
  - the day is before the accounting opening date, or in a VAT quarter that has been filed or paid;
  - the record was changed in the meantime;
  - nothing would change.
- A repeated request from the second computer is not booked twice.

**Database:**
- two new columns on purchase returns (method and ID of the repayment), added automatically;
- no existing data is changed.

**Accounting, VAT and bookings:** unchanged except for the corrections described above.

**Known limits:**
- **Second computer on v0.8.101:**
  - has no **Correct Transfer** and no **Change method** button;
  - it can still cancel a purchase return; the repayment then uses the method of the original refund;
  - it cannot delete invoices (deleting has always been main computer only).
- **Unchanged from v0.8.123:** all known limits listed there still apply, except the two that this release adds: internal transfers and the repayment when a purchase return is cancelled.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
