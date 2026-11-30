# LATAIF v0.8.117

Much smaller AI data. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock. Existing AI data stays as it is.**

## Compact AI photo data

- New AI photo data (used for the duplicate check) is stored in a compact format: about **3 KB instead of about 29 KB** per item.
- Existing AI data keeps working unchanged — the app reads the old and the new format.
- Nothing is re-analysed, no AI request is made because of this change, and the duplicate check and photo comparison give the same results (checked against the current stock: all values identical).

## Optional: convert the existing AI data

- A separate maintenance step can convert the existing AI data to the compact format. On a copy of the current data the database went from **40.2 MB to 27.2 MB**, with all AI data identical afterwards.
- This step is **not** part of the update. It is done separately, with the app closed and after a full backup.

**Database:** no change to the structure. No new field.

**Going back to v0.8.116:** possible at any time before the optional conversion. After the conversion, first run the "back" step of the maintenance tool (or restore the backup made before the conversion), then install v0.8.116.

**Known limits:**
- **Second computer on v0.8.101:** works as before (it does not receive AI data).
- **Unchanged from v0.8.116:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
