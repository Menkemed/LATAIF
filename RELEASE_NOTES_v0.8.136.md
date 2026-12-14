# LATAIF v0.8.136

**Installing the update deletes no item, photo, invoice, payment, booking or stock.**

## Lists

- **Invoices:**
  - New date filter.
  - Sortable columns.
  - A total line for Total, Paid and Remaining. These are invoice amounts, not revenue.
  - The CSV export contains exactly the list shown.
- **Expenses and Purchases:**
  - New date filter.
  - Sortable columns.
  - Totals of the list shown, without cancelled entries.
- **Date filter** also on Banking, Credit Notes, Offers, Orders, Approval Transfers, Consignment Items and Scrap Trades.
- **Collection** can be sorted.
- The chosen date filter stays when you go back to a list.

## Business Reports

- **One period for all reports:** Today, Yesterday, This Week (Monday–Sunday), This/Last Month, This/Last Quarter, This/Last Year, All Time or Custom.
- **Each report figure can be clicked** to open the list of documents behind it for that period.
- **Filters:**
  - Only the filters that apply to a report are shown.
  - The supplier filter also applies to Expenses and Payables.
- **Exports:**
  - Excel, PDF and CSV exports contain the lists of the period.
  - The CSV export names the report, the period and the filters in its first line, like Excel and PDF.
- "Stock by Category" no longer shows duplicate rows.

## Inventory — Stock Movements

- **New section:** the Inventory report shows the stock movements of the period. It covers purchased items, sold items, customer returns, supplier returns and stock adjustments.
- **What is counted:**
  - Only the documents themselves: purchases, invoices, returns and posted stock adjustments.
  - Each document line once.
  - Own stock and consignment are totalled separately.
  - Service items and bulk metal are not included.
- **Valuation:** the item's current purchase price. Additional costs are not part of it. There is no historical opening or closing stock.
- Items and documents can be clicked.
- The second computer (PC2) reads the stock adjustments from the main computer and shows the same list.
- Current stock and stock value are shown as before.

## Fixes

- **Bulk-only invoices:** an invoice with only bulk lines (for example gold or silver by weight) could not be saved again with "Save Changes". It can now.
- **PC2 — repair material:**
  - When the main computer refused repair material, for example because its cost date lies in a VAT quarter that is already paid, PC2 showed "No answer from the primary — unclear whether saved". It also kept an unresolved entry, although nothing had been saved.
  - PC2 now shows the clear reason, and nothing is left open.
- **Stock movements:** the item name stays readable in a narrow window.

## Unchanged

- Only fully paid invoices count as revenue. Unpaid and partly paid invoices are not in revenue or in the NBR VAT report.
- Invoices, payments, bookings and stock are unchanged.
- VAT periods, VAT calculation and the NBR export are unchanged.
- The update changes no data and adds no new database structure.
- List totals are document amounts, not accounting revenue.

## Notes

- The second computer (PC2) must be updated to this version before it is used again.
- Open test findings and known limitations are listed in `docs/ux-improvements-0136.md`.
