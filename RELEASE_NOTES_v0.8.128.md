# LATAIF v0.8.128

This release makes picking items safer in invoices and orders, lets one item appear in several offers, shows an internal VAT figure on margin invoices, and shows all variant photos on the Collections model cards. **Installing the update deletes nothing and changes no item, invoice, offer, purchase, order, payment, booking or stock.** There is no new database table or column.

## Invoices and orders: an item can't be picked twice

- **New / Edit Invoice:** An item already chosen in one line is no longer offered in the next line once all of its pieces are used. An item with several pieces stays available until every piece is on the invoice; the list shows how many pieces are left, for example "stock 1 (2 on this invoice)".
- Lot selection only offers lots that still have free pieces, and shows how many are free.
- **New Order:** An existing item can be chosen in one line only.
- Offer, Agent Transfer and Production were already safe and are unchanged.

## Invoices: internal margin VAT

- On a margin-scheme invoice, **3 · Pricing** and the **Summary** now also show "+ Margin VAT (internal)". With mixed tax schemes, "= Total VAT (internal)" adds it to the normal VAT.
- This is a display for you only. It changes no booking, and the printed invoice and PDF are unchanged.

## Offers: one item in several offers

- The same item can now be offered to several customers at the same time.
- An item stays "Offered" as long as at least one open offer contains it. It returns to "In stock" only when the last open offer is rejected, expires, is deleted or no longer contains it. Before, an expired or deleted offer could leave an item marked "Offered" for good.
- An item that is sold, or bound otherwise, is never changed by this.
- The same item can't be added twice to one offer, on the main computer and on PC2.
- **Offer list:** The action buttons wrap onto a second row instead of covering the date, also in a narrow window.

## Collections: all variant photos on the model card

- When the available pieces of a model have **different photos**, the model card shows the photo of one piece large, its name (for example "Pink stone") centered below it, and a small photo of each variant underneath.
- Move the mouse over a small photo to see it large. A click on a small photo, or on the large one, opens exactly that piece.
- The same photo is shown only once. A model whose pieces all share one photo looks as before.
- With many variants, the row of small photos scrolls sideways (mouse wheel over the row), and the card keeps its size.
- Sizes, prices and stock counts on the card are unchanged.

## Notes

- Works the same on the main computer and on a second computer (PC2).
- Items that an older expired offer left marked "Offered" stay as they are; nothing is changed retroactively.
- Additional Costs on purchases and partial sale (PARTLY_SOLD) are not part of this release.
