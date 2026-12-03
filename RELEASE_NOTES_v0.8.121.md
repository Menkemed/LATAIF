# LATAIF v0.8.121

Agent sales you collect yourself ("I collected from customer") and an optional last name for clients. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.** Existing transfers and the usual "Agent collected" flow stay exactly as they are.

## Agent sale: "I collected from customer"

- **Create Invoice** on a sold agent transfer now asks **who collected from the buyer**:
  - **Agent collected** (as before, default): the invoice goes to the agent over the settlement amount. Nothing changes.
  - **I collected from customer** (new): a normal customer invoice to the end customer over the full sale price, with the usual VAT and payment logic. The agent's receivable from the sale is reversed in the same step; revenue and cost of goods are booked once.
- The **agent share** is booked as an expense and as a payable to the agent. Two optional deductions (off by default):
  - **Deduct VAT**: deducts the actual VAT of the invoice (for margin invoices: the margin VAT).
  - **Deduct Credit Card Fees**: deducts the actual, non-refunded card fees of the invoice.
  - A later change (deductions, return, credit note) books only the difference.
- **Agent share panel** on the transfer:
  - **Pay agent share** (cash, bank or Benefit, also in parts).
  - **Offset against agent receivable**: settle the share against an open "Agent collected" receivable of the same agent, without money.
  - **Reclaim**: if the agent was paid more than the share, record the repayment (cash, bank or Benefit, also in parts) or **offset it against an open agent share** of another "I collected" transfer of the same agent.
  - Every payment or offset can be **reversed** with a reason. Reversing an offset reverses both sides.
- **Planned collection**: when creating the transfer, when marking it sold, or later in the transfer's panel you can mark **who will collect** (Not set / Agent collected / I collected from customer), independent of the deductions. It can be changed until the invoice is created. **Create Invoice** is preselected accordingly.
- The agent page shows receivables and payables separately and offers a **Settlement Statement**.
- **Undo convert** works as before (only for an unpaid invoice without agent payments or offsets). The VAT lock, the accounting opening date and the audit history apply unchanged.
- Works the same on the main computer and on a second computer with v0.8.121.

## Clients: last name optional

- **New Client**, **Edit Client** and the quick **+ New Client** dialog need only the **first name**. The last name is optional and can be removed.
- An existing first name cannot be emptied. The NBR export keeps its name format.

**Database:** additive only. Two new tables for the agent sale ("I collected") and one new optional field (planned collection). Existing data is not changed.

**Accounting, VAT and bookings:** unchanged for everything except the new "I collected from customer" flow.

**Known limits:**
- **Second computer on v0.8.101:** cannot choose "I collected from customer" and has no agent share panel. Create Invoice there stays "Agent collected" as before. A transfer marked "I collected" (or with deductions chosen) is refused there with a clear message and nothing is changed; the same applies to recording an agent settlement on it. Use the main computer, update the second computer, or change the planned collection to "Agent collected".
- The second computer on v0.8.101 has no optional last name in its client forms (the main computer accepts both).
- **Unchanged from v0.8.120:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
