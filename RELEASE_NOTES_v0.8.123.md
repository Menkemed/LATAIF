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
- **Banking**: agent settlement payments, partner payments and partner item payments, metal payments, loans and loan repayments, customer and supplier credit refunds, supplier prepayments, old gold (scrap) payments, consignment payouts, and refunds from cancelling an order, from a sales return and from a purchase return.
- **Purchases**: the payment on the automatic purchase of a consignment sale is changed as a consignment payout.
- **Sales return refund:** a card fee carried by the customer moves with a change between cash and bank. Moving such a refund to Benefit is refused.
- **Purchase return refund:** the refund and the refunded added costs move together.
- **Consignment payout:** only the payment method changes. Ownership, sale, settlement, status and amount of the consignment stay as they are.
- **Agent > share panel**: agent share payments and repayments.
- **Analytics > Finance > VAT quarters**: tax payments.

## Changed behaviour

- **Invoice payments:** changing the method in Manage payments now requires a reason and follows the same rule. It is no longer possible together with the amount, the date or the note.
- **Repairs:** once the customer payment of a repair is booked, its method and card type can no longer be changed with Edit > Save. Use **Change method**. The first entry of the payment and removing it ("None") work as before.
- **Loans:** once a loan is booked, its cash account can no longer be changed with Edit. Use **Change method** in Banking. Amount, counterparty and due date can still be edited as before.
- **Old gold (scrap) trades:** once a trade is booked, the method of an existing payment can no longer be changed with Edit. Use **Change method** in Banking. Adding or removing payments and changing amounts work as before.
- **Banking list:** consignment payouts are shown per booking (also partial payouts), and refunds from cancelling an order now appear as an outflow. Balances are unchanged; they always came from the bookings.

**Database:** no change.

**Accounting, VAT and bookings:** unchanged except for the corrections described above.

**Known limits:**
- **Second computer on v0.8.101:** has no **Change method** button. Changing the method of a booked invoice payment, repair payment, loan or old gold payment from it is refused, and nothing is changed. Use the main computer, or update the second computer.
- Not included: internal transfers between cash and bank; a sales return refund that went back to the card (the processor fee refund depends on it); the repayment to the supplier when a purchase return is cancelled.
- Old gold Edit: if a payment is removed and the next one moves up with a different method, saving is refused. Change the amounts instead, or align the method with **Change method** first.
- **Unchanged from v0.8.122:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
