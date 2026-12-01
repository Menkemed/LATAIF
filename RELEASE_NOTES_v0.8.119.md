# LATAIF v0.8.119

Search by Photo, a cheaper duplicate scan, and safer maintenance. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock.**

## Search by Photo (Collections)

- New button **Search by Photo** next to the Collections search bar.
- Choose a customer photo and see a preview. The search shows its progress and can be cancelled at any time.
- You get up to **20 similar items**, shown as item cards with their similarity. Available items come first; sold items are marked **SOLD**.
- Hint: *For best results, use a front-facing photo.* A watch photographed from the side or from the back is found less reliably.
- The search uses the existing AI photo descriptions of your items. Nothing is recalculated. The customer photo is not stored anywhere.
- **Cost:** about 0.0035 USD per search, counted under *Settings → AI* as "Search by Photo". There is no automatic second AI check.
- **On the second computer:** the same button and dialog. The search runs on the main computer, where the AI key and the item descriptions stay; only the photo and the results travel. Only one photo search runs at a time on the main computer.

## Duplicate scan (Settings → Duplicates)

- The AI now compares each pair of photos only once. A repeated scan reuses earlier answers, also after a restart. Only pairs with a new photo are checked again.
- Two items with byte-identical photos count as a duplicate without an AI call, but only if the existing rules allow the pair at all (same category, not the same model group, not two different serial numbers).
- The scan message shows how many AI checks were new and how many were reused.
- Failed or unreadable AI answers are never remembered; they are retried on the next scan.
- **Unchanged:** the threshold (0.75), the rules, and the photo quality sent to the AI.

## Safer maintenance

- While LATAIF runs, it now holds a lock file in the data folder (`LATAIF-AKTIV.lock`). Maintenance tools refuse to run while LATAIF is open, also under another Windows user.
- While a maintenance tool runs, LATAIF does not start. The same applies to a pending move of the data folder: neither the old nor the new folder can be maintained until the move has finished.
- If LATAIF or a tool crashes, the next run detects it safely. Restoring a backup set still clears an interrupted maintenance.

**Database:** no change. No new field. The duplicate-scan answers are kept in the app's local storage of this computer (at most about 2 MB).

**Known limits:**
- **Second computer on v0.8.101:** works as before, but has no Search by Photo button. Search by Photo on the second computer needs v0.8.119 there as well.
- **Search by Photo** finds items from other angles less reliably (watches seen from the side or back). Treat results as suggestions.
- **Unchanged from v0.8.118:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
