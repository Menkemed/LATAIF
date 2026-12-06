# LATAIF v0.8.126

This release improves how item details are shown. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.** There is no new database table or column.

## Item description in the hover card and in invoice line details

- The **hover card** of an item now shows the item **description** in full, under the item name. This applies everywhere the card is used: the item pickers (Direct Sale / invoice, offer and order, purchase, "Variant of existing", production, order line), the item-name hover in purchases and groups, the stock check, the agent transfer list, the transfer detail and the photo search.
- In **New Invoice / Edit Invoice**, the expandable **details** of a line (chevron in front of the item) now show the description below the item specs.
- The details button is now also there for an item that has **only a description** and no other specs.
- A description that is already part of the item name is **not shown twice**, the same rule as on the printed invoice.
- The description on the invoice itself (detail page, PDF, receipt) is **unchanged**.

## Hover cards always stay inside the window

All item hover cards and the repair list hover card now use **one positioning rule**:

- The card never sticks out of the window, at the top, the bottom or the side. Shown near the bottom of the window, it moves up.
- Nothing is cut off. A card that is taller than the window (very long description, small window) is limited to the window height and **scrolls inside**; the **mouse wheel** scrolls the card while it is shown.
- The usual placement (next to the list or the mouse pointer) is kept. The card still disappears when the mouse leaves the item.

## Tests

- Three outdated test checks (fixed list positions and an untracked table name in the payment method correction) were replaced by content checks; no rule was relaxed. The payment method correction now names each touched table explicitly for the sync check. No change to bookings.

## Notes

- Works the same on the main computer and on a second computer (PC2).
- Additional Costs on purchases and partial sale (PARTLY_SOLD) are not part of this release.
