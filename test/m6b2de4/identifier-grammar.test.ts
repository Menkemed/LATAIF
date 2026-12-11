// M6-B2DE4 §8 — the identifier grammar contract, TypeScript side.
//
//  1. SEMANTIC drift: run the REAL TS validator (apply-change.ts isValidSyncIdentifier) over the
//     SHARED fixture test/fixtures/sync-identifier-vectors.json — the SAME file the Rust test
//     `identifier_grammar_matches_shared_vectors` runs. If the two grammars ever disagree on one
//     vector, one of the two gates goes red.
//  2. Coverage: extract EVERY table and column name from the live frontend schema and prove each
//     passes the validator — so turning the gate on can never reject a real sync.
//
// Run: node test/m6b2de4/identifier-grammar.test.ts

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { isValidSyncIdentifier } from '../../src/core/sync/apply-change.ts';

let pass = 0;
const fails: string[] = [];
const check = (c: unknown, m: string) => { if (c) pass++; else fails.push(m); };

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../..');

// ── 1. Shared-vector semantic drift ─────────────────────────────────────────
const vectors = JSON.parse(readFileSync(join(repo, 'test/fixtures/sync-identifier-vectors.json'), 'utf8'));
for (const a of vectors.accept) {
  check(isValidSyncIdentifier(a) === true, `shared vector must ACCEPT ${JSON.stringify(a)}`);
}
for (const r of vectors.reject) {
  check(isValidSyncIdentifier(r) === false, `shared vector must REJECT ${JSON.stringify(r)}`);
}
check(vectors.accept.length >= 10 && vectors.reject.length >= 20, 'the shared vector set is substantial');

// ── 2. Live frontend schema coverage (49 tables / 193 columns) ──────────────
const schemaSrc =
  readFileSync(join(repo, 'src/core/db/database.ts'), 'utf8') +
  '\n' +
  readFileSync(join(repo, 'src/core/operations/migration.ts'), 'utf8');

const tables = new Set<string>();
for (const m of schemaSrc.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([A-Za-z0-9_]+)/g)) {
  tables.add(m[1]);
}
const columns = new Set<string>();
for (const m of schemaSrc.matchAll(
  /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+(TEXT|INTEGER|REAL|BLOB|NUMERIC|BOOLEAN|DATETIME|TIMESTAMP)\b/gm,
)) {
  columns.add(m[1]);
}

for (const t of tables) check(isValidSyncIdentifier(t), `frontend table ${JSON.stringify(t)} must be canonical`);
for (const c of columns) check(isValidSyncIdentifier(c), `frontend column ${JSON.stringify(c)} must be canonical`);

// The measured counts (bash-verified): 49 frontend tables, 193 distinct columns. (The directive's
// "22 tables" is the EMBEDDED server schema, checked Rust-side by the exhaustive inventory test;
// the frontend the sql.js apply path writes to has 49 tables — all also canonical.)
// MOBILE-04B2A2: the +1 table is the local-only `mobile_upload_receipts`; its +5 previously-unseen
// distinct column identifiers are authenticated_user_id, upload_event_id, create_batch_id,
// canonical_product_metadata_hash, prepared_manifest_hash (the other 6 already existed elsewhere).
// SYNC-SAFETY-A1: the +1 column is `seq_year` on document_sequences — the year a document counter
// belongs to, so transfer numbers keep restarting per year while the counter can never be pulled
// back down inside a year.
// v0.8.58: +1 table `repair_gold_usage_history` with 8 previously-unseen column identifiers
// (received_grams, used_grams, remainder_grams, leftover, shop_kept_grams, gold_payable_id,
// gold_credit_id, recorded_by) — all canonical, checked above.
// VAT-PERIOD-LOCK: +1 local table `vat_filings` (the explicit "VAT filed" record, primary-only, not synced)
// with 4 previously-unseen column identifiers (filed_at, filed_by, invoice_count, snapshot_json) — canonical.
// PARTNER-ITEMS: +2 local tables `item_participations`, `item_partner_movements` (primary-only, not synced) with 7
// previously-unseen column identifiers (party, share_bp, cost_share, basis_json, cancelled_at, cancelled_by, group_id) — canonical.
// BULK METAL V1: +2 tables `bulk_lot_movements` (synced), `bulk_lot_sequences` (primary-only) with 10 previously-unseen
// column identifiers (action_id, bulk_type, business_date, lot_id, reverses_movement_id, seq, value_after_fils,
// value_fils, weight_after_mg, weight_mg) — canonical.
// STOCK-ADJUSTMENT Phase 1: +1 table `stock_adjustments` (synced) with 11 previously-unseen column identifiers (accounting,
// adjustment_number, cancel_reason, lots_json, purchase_price_hint, qty_after, qty_before, reason_category, status_after,
// status_before, value_booked) — canonical.
// OPENING BALANCES: +1 table `opening_balance_items` (synced) with 8 previously-unseen column identifiers — canonical.
// B1 OPENING ACCOUNTING: +1 table `opening_account_items` (synced) with 2 previously-unseen column identifiers (corrects_id, counterparty_name) — canonical.
// PURCHASE-EDIT Phase 2: +2 local tables `purchase_edits`, `cost_corrections` (primary-only, not synced) with 15
// previously-unseen column identifiers (booking_date, correction_kind, correction_number, economic_date, edit_id, edit_no,
// kinds, new_unit_cost, old_unit_cost, reversed_at, reversed_reason, sale_tax_scheme, unit_delta, vat_estimate, vat_status) — canonical.
// CONSIGNMENT D3: +1 local table `supplier_credit_refunds` (primary-only, not synced) with 3 previously-unseen column
// identifiers (consignment_id, received_at, supplier_credit_id) — canonical.
// MIXED INVOICE P1c: +1 local table `customer_credit_refunds` (primary-only, not synced) with 1 previously-unseen column
// identifier (customer_credit_id) — canonical.
// CUSTOM-ORDER K2/K3a: +2 synced tables `order_deposit_applications`, `gold_payable_settlements` and the gold_payables
// columns book_value/book_value_date, with 9 previously-unseen column identifiers — canonical.
// CUSTOMER ACCOUNT B1/C (v0.8.100): +1 synced table `party_offsets` with 10 previously-unseen column identifiers (offset_number,
// receivable_type, receivable_id, receivable_payment_id, payable_type, payable_payment_id, offset_date, reversed_by,
// reversal_payment_id, reverse_reason) — canonical; partners.linked_customer_id and party_offsets.settlement_number are
// ALTER TABLE columns (linked_customer_id already known from suppliers).
// v0.8.101 S5: +1 local table `customer_credit_offsets` (primary-only, not synced) with 1 previously-unseen column identifier (movement_id) — canonical.
// ARTIKELVARIANTEN (23.11.2026): +1 local table `product_models` (primary-only) with 1 previously-unseen column identifier (model_key) — canonical.
// v0.8.121 I COLLECTED: +2 local tables `agent_transfer_collection`, `agent_share_movements` (primary-only, not synced) with 7
// previously-unseen column identifiers — canonical.
// ADDITIONAL COSTS & ITEM HISTORY (11.12.2026): +1 local table `item_cost_entries` (primary-only) with 5 previously-unseen column
// identifiers (entry_date, origin, removed_at, removed_by, remove_reason) — canonical.
// RECOVERY (§15.3): +2 local tables `sync_mirror_dirty`, `sync_mirror_baseline` (never synced) — canonical identifiers.
check(tables.size === 72, `frontend table count is 72 (got ${tables.size})`);
// CUSTOM-ORDER Review: gold_payable_settlements.cost_mode (vat_status gibt es schon) — +1 → 272; party_offsets +10 → 282.
check(columns.size === 296, `frontend distinct column count is 296 (got ${columns.size})`);

console.log(
  `M6-B2DE4 identifier-grammar: ${pass}/${pass + fails.length} checks passed ` +
  `(shared vectors: ${vectors.accept.length} accept / ${vectors.reject.length} reject; ` +
  `frontend schema: ${tables.size} tables / ${columns.size} columns, all canonical)`,
);
if (fails.length) {
  for (const f of fails) console.error('  ✗', f);
  process.exit(1);
}
console.log('OK — Rust and TS agree on every shared vector; every live table and column is a canonical identifier.');
