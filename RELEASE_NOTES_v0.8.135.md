# LATAIF v0.8.135

**Installing the update deletes no item, photo, invoice, payment, booking or stock.**

## Branch Views (read-only)

- **What:** The owner can look at the data of other branches (for example Yateem Center and Babul Bahrain) on this computer, **read-only**. Nothing can be changed in a branch view.
- **How it works:**
  - A branch sets up **Snapshots of this branch** in Settings → Branch Views, chooses a shared folder (for example Google Drive) and sets a branch password.
  - It then writes an encrypted copy of its data and photos to that folder a few minutes after saving.
  - On the owner's computer, the branch is added once under **Other branches (read only)** in Settings → Branch Views and opened from the branch selector.
  - Each branch view opens in its own window, with its own password and data, separate from this computer's own data.
- **Security:**
  - Data and photos are encrypted.
  - A branch view opens only for branches added on this computer.
  - After the first opening the last copy stays available offline, encrypted.
  - Changing the branch password keeps all photos readable.
- **Versions:** A branch with a different LATAIF version can still be viewed if its data structure is compatible. Incompatible or foreign data is rejected and nothing is opened.
- **Nothing changes without setup:** Without Branch Views set up, LATAIF works exactly as before and writes no snapshots.

## Business Reports

- **Net Revenue** is now Gross Revenue minus **all** VAT, including the margin VAT.
- **Sales:** Sales shows **Standard VAT**, **Margin VAT** and **Total Sales VAT**. Gross Revenue − Total Sales VAT = Net Revenue. The CSV export shows the same lines.
- **Profit** no longer contains the margin VAT. Profit = Net Revenue − purchase cost. This applies to:
  - Business Reports, including staff and invoice lists;
  - Analytics (Total Profit, Profit after VAT);
  - the executive summary and AI figures.
- Additional costs reduce the actual profit of an item once; they are expenses, not purchase cost.
- **Unchanged:**
  - Only fully paid invoices count. Unpaid and partly paid invoices are not in revenue or in the NBR VAT report.
  - Invoices, payments and bookings.
  - VAT periods and the NBR export.

## Notes

- The second computer (PC2) must be updated to this version before it is used again.
- Known limitations are listed in `docs/ai/plan-filial-ansicht.md` (§12–§14) and `docs/mixed-invoice-contract.md` §2.
