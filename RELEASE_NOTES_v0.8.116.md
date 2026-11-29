# LATAIF v0.8.116

Leaner AI: less data to the second computer, no repeated AI requests for the same photo, a local AI usage meter, and a working duplicate scan. **Installing the update deletes nothing and changes no item, invoice, payment, booking or stock. Existing AI data stays as it is.**

## Less data to the second computer

- The item list no longer carries the AI photo vectors (about 29 KB per item). The second computer does not need them; photo and duplicate checks run on the main computer.
- Measured in the test: 22 items, 319 KB → 31 KB per list load. For the current stock this is roughly 15 MB → 1 MB.

## Fewer AI requests

- **Gallery changes:** adding, removing or reordering further photos no longer triggers a new AI photo analysis. Only a different **main photo** does.
- **Same photo, same result:** if another item already has exactly the same main photo (for example model variants sharing a photo), its photo description and AI data are reused — no AI request. Reuse only happens for the same photo, the same AI model and the same instruction; anything else is analysed fresh.
- Existing AI data is not changed and not re-analysed.

## AI usage on this computer

- **Settings → AI** shows a small monthly overview: requests per function and model, requests saved by reuse, tokens and an estimated cost.
- The cost is an **estimate from list prices** (USD), not your invoice. **Failed requests are not counted yet.**
- Only monthly totals are kept (a small file in the data folder, included in every backup) — no photos, texts or item data.

## Duplicate scan and backfill

- **Settings → Duplicates → Find Duplicates (AI)** now includes items whose photos are in the photo store. Before, these items counted as "without photo" and the scan button often stayed disabled.
- Pieces of the same model and pieces with different serial numbers are not compared (as in v0.8.113). Found groups are only shown for your decision — nothing is deleted or merged automatically.
- **Backfill Embeddings** now also handles items with photos in the photo store. It only analyses items whose AI data is missing or unreadable; existing AI data is never touched.

**Database:** no change. No new field.

**Known limits:**
- **Second computer on v0.8.101:** works as before and also receives the smaller item list.
- The duplicate check for items that arrive by the old LAN sync is unchanged (it is not used in the current setup).
- **Unchanged from v0.8.115:** all known limits listed there still apply.

**Before you update:**

1. Stop entering anything on the phone, and wait until every phone upload has been processed on the main computer.
2. Check **Unresolved saves** on the second computer. Clarify open entries; do not remove them blindly.
3. Close both computers.
4. Make a full archive copy of the data folder (both databases, the complete media folder, the staging folders and the key files) on E: and F:, and check it.

**Update** the main computer. The second computer can stay on v0.8.101 for now.
