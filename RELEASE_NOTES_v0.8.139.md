# LATAIF v0.8.139

**Installing the update deletes no item, photo, invoice, payment, booking or stock.**

## Partners in daily work

- **Partner items are marked everywhere.** A lilac "Partner · 50%" tag in Collection/Inventory and in the product
  selection of a new invoice. New filter: All / Own / Partner items, and by partner name.
- **Item Details and Purchase Details** show the partner information: agreed cost shares (LATAIF and partner), purchase
  price and additional costs, payments to LATAIF and directly to the supplier, the balance and the settlement of sold items.
  Partner payments can be recorded, edited and reversed right there.
- **New Purchase:** an optional partner payment per line (Not paid yet / Paid to LATAIF / Paid directly to supplier) with
  amount, date and method. It is booked exactly once together with the purchase.
- **Clear balance wording:** "We need to pay [partner]", "[partner] needs to pay us", "No outstanding balance" — also in
  reports, filters, dialogs and messages.

## Other improvements

- Returns are counted the same way in Reports and the Dashboard.
- Invoice Detail shows the invoice date next to the number.
- Purchases list sorted by purchase date, newest first.
- New Repair is the same on desktop and mobile (Watch preselected); repairs with a stone list save correctly.
- Product preview on hover in Consignment and Approval.

## Notes

- No new database tables or columns. No change to VAT, card fees or the NBR export.
- Update the Primary first. PC2 keeps working with the older version; update PC2 to 0.8.139 afterwards
  (before updating, check that it has no unsent changes).
