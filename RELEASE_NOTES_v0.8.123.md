# LATAIF v0.8.123

Correct the payment method of a payment that is already booked, for example a payment booked as bank that was really paid in cash. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.**

## Change payment method

- A payment that is already booked has a **Change method** button. Choose the new method and enter a reason; the reason is required.
- The payment keeps its ID, number, amount and date. The old booking is reversed **on the original payment day**, and the same booking is made again on that day with the new cash account (Cash, Bank, Benefit or Card).
- Card fees are handled on the same day. Moving away from the card cancels the old fee; moving to the card books the fee with the existing rates. Card fees apply only to invoices, repairs and orders.
- An agent share that depends on the card fee ("I collected from customer" with Deduct Card Fees) is recalculated.
- Every change is recorded in the audit history with the old and the new method and the reason.
- Only an **Admin** can change a payment method. It works on the main computer and on an updated second computer.
- It is refused, and nothing is changed, when:
  - the payment day is before the accounting opening date, or in a VAT quarter that has been filed or paid;
  - the payment is a credit, an offset or a deposit application, or is cancelled;
  - the record was changed in the meantime.

**Where:**
- **Purchases**, **Expenses**, **Invoices** (Manage payments), **Repairs** and **Orders**: at the payment.
- **Banking**: agent settlement payments, partner payments and partner item payments, metal payments, loans and loan repayments, customer and supplier credit refunds, supplier prepayments, and old gold (scrap) payments.
- **Agent > share panel**: agent share payments and repayments.
- **Analytics > Finance > VAT quarters**: tax payments.

## Changed behaviour

- **Invoice payments:** changing the method in Manage payments now requires a reason and follows the same rule. It is no longer possible together with the amount, the date or the note.
- **Repairs:** once the customer payment of a repair is booked, its method and card type can no longer be changed with Edit > Save. Use **Change method**. The first entry of the payment and removing it ("None") work as before.
- **Loans:** once a loan is booked, its cash account can no longer be changed with Edit. Use **Change method** in Banking. Amount, counterparty and due date can still be edited as before.

**Database:** no change.

**Accounting, VAT and bookings:** unchanged except for the corrections described above.

**Known limits:**
- **Second computer on v0.8.101:** has no **Change method** button. Changing the method of a booked invoice payment, repair payment or loan from it is refused, and nothing is changed. Use the main computer, or update the second computer.
- Not included: internal transfers between cash and bank, consignment payouts, and refunds from cancelling an order, from a sales return or from a purchase return.
- Editing an old gold trade with Edit can still change its methods as before. That edit reverses today and books on the trade day.
- **Unchanged from v0.8.122:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
