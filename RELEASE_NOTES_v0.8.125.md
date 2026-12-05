# LATAIF v0.8.125

This release simplifies how a consignment with a fixed agreed payout is settled. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.** Old consignment sales stay exactly as they are until you move them yourself (see below).

## Consignment: the purchase is always the agreed payout

For a consignment with a fixed agreed amount (Agreed + Excess), the consignor purchase created by the sale now **always carries the agreed payout**, whatever the selling price:

| Agreed Price | Selling Price | Consignor purchase | Your result (before VAT and fees) |
|---:|---:|---:|---:|
| 350 | 500 | 350 | +150 |
| 350 | 350 | 350 | 0 |
| 350 | 250 | 350 | −100 |

- **No separate "ConsignorLoss" expense** is created any more. This applies to Record Sale, Multi-Sale, Direct Sale (mixed invoice), the phone and invoice corrections.
- The whole amount you owe the consignor is on the purchase. You pay it with the normal purchase payments: partial payments and the full payout.
- A sale below the agreed amount shows as a **negative margin** on the invoice line (cost 350, sale 250). The loss is not booked twice.
- Selling below the agreed amount still needs the confirmation in the sale dialog. The text now says "LATAIF's loss on the sale".
- The percentage model, Agent Sale and Additional Costs are unchanged.

## VAT

- **Margin scheme:** unchanged. A negative margin gives 0 margin VAT, as before.
- **VAT 10 % on the sale:** unchanged. It depends only on the selling price.
- **Existing tax choices** on items and lines are kept.
- **Only change:** when the consignor issues a **VAT 10 % tax invoice**, the input VAT is now calculated from the full agreed payout, so it matches the consignor's tax invoice. Almost all consignor purchases are without VAT, so this rarely applies.

## Old consignment sales (before v0.8.125)

Older sales below the agreed amount have a purchase at the selling price plus a separate ConsignorLoss expense. They stay as they are.

- **If you edit such a line** (price or tax) in **Edit Invoice**, it follows the new rule: the purchase takes the full payout and the loss expense is cancelled. If that expense was already paid, you choose consignor credit or reclaim, as before.
- **To move an old loss without changing the line:**
  1. Open the invoice and choose **Edit**.
  2. The consignment card shows "old consignor loss expense …". Tick **Move it into the consignor purchase**.
  3. Enter a reason and save.
- **What the move does:**
  - The same purchase (same number and date) carries the full payout, and the old expense is cancelled.
  - The invoice itself (number, amounts, VAT, payments, dates) does not change.
  - The total owed to the consignor and your result stay the same. The loss moves from the expense into the cost of the line.
  - All bookings are made **on the original sale day**, and the move is recorded in the audit history.
- **Rules for the move:**
  - **Admin** only, on the main computer or an updated second computer.
  - It is refused, with nothing changed, if the old expense is already paid (check it with the accountant), if the day is before the accounting opening date or in a filed or paid VAT quarter, or if the record was changed in the meantime.

**Database:** no new tables or columns. No existing data is changed by the update.

**Accounting and bookings:** unchanged, except for the new rule for new consignment sales and the optional move described above.

**Known limits:**
- **Second computer on v0.8.101:**
  - its consignment sales follow the new rule (the main computer decides);
  - it cannot move an old loss: it has no checkbox, and its invoice corrections leave old cases as they are.
- **VAT 10 % consignor purchases:** please confirm the input VAT on the full payout with the accountant.
- **Unchanged from v0.8.124:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
