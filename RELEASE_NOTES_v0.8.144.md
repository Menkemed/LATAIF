# LATAIF v0.8.144

**Installing the update deletes no item, photo, invoice, payment, booking or stock.**

## Approval — combined invoices

- **Choose the invoice date:** when you sell several approval items on one invoice, you can now choose the invoice date
  (today is suggested).
- **Correct sale date:** on the Primary you can correct the invoice date and the sale dates of a combined invoice later, also
  when it is partly paid (not once a final invoice has been issued). Payments keep their own dates and amounts. The reason is
  recorded in the history.
- Dates in these windows are shown as DD/MM/YYYY; the action buttons always stay visible.
- **Clear message if saving fails:** if an entry could not be written to disk, LATAIF says so, asks you not to enter it again,
  and keeps the notice visible.

## Data safety

- If the database rejects the final step of a booking, the whole booking is now undone at once. Before, the next simple change
  could be lost without a message.
- If LATAIF cannot tell whether a booking was undone, it now stops all writing, saving and syncing until you restart it. The
  restart loads the last correctly saved state.

## Notes

- No new database tables or columns. No change to the printed invoice, VAT, card fees or the NBR export.
- Update the Primary first. PC2 keeps working with the older version; update PC2 to 0.8.144 afterwards
  (before updating, check that it has no unsent changes).
