# LATAIF v0.8.118

A fix for deleted expenses. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.**

## Deleted expenses leave no payment behind

- When an expense with a payment was deleted very soon after it was created, the payment could come back after the next sync — without its expense. The bookings were always reversed correctly, so balances were never affected.
- Now every deleted payment is passed on to the sync as well (deleting an expense, an order line, an order, or cancelling a repair line). If this cannot be recorded, nothing is deleted.
- Reversal bookings are unchanged.

**Not changed by this update:** one leftover payment from 25.11.2026 (expense EXP-2026-000033, 180 BHD) stays in the data; it has no effect on any balance.

**Database:** no change. No new field.

**Known limits:**
- **Second computer on v0.8.101:** works as before (it cannot delete expenses).
- **Unchanged from v0.8.117:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
