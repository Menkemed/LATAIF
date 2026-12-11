// ════════════════════════════════════════════════════════════════════════════
// MEDIA-03A-R3 §6 — Sync allowlist (50) vs B2DE4 identifier scan (48) reconciliation
//                   + the COMPLETE 50-table sync contract proof.
//
// Run: node test/media03a/sync-contract.test.ts
//
// Two DIFFERENT sets over two DIFFERENT sources were being conflated:
//
//   sync50  — the active sync-apply allowlist. Source: src/core/sync/sync-business-schema.json
//             (`tables`). These are the business tables the sync apply path may write.
//   b2de48  — the tables the B2DE4 identifier-grammar gate scans. Source: the CREATE TABLE
//             statements in database.ts + migration.ts ONLY (schema.sql is NOT scanned).
//             B2DE4 proves every such identifier is CANONICAL; it is a grammar-coverage
//             subset, NOT a statement about which tables are synced.
//
// This gate computes the exact set-difference both ways, pins the DDL source of every
// divergent table, and proves all 50 allowlist tables are backed by real DDL AND covered
// by an explicit field contract — so "48" is never mistaken for "the whole sync schema".
// ════════════════════════════════════════════════════════════════════════════

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MEDIA_TABLES } from '../../src/core/db/media-schema.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

let PASS = 0, FAIL = 0;
const fails: string[] = [];
function ok(cond: unknown, msg: string): void {
  if (cond) PASS++; else { FAIL++; fails.push(msg); console.log(`  ✗ ${msg}`); }
}

const CREATE_TABLE = /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([A-Za-z0-9_]+)/g;
function scan(rel: string): Set<string> {
  const out = new Set<string>();
  for (const m of readFileSync(join(repo, rel), 'utf8').matchAll(CREATE_TABLE)) out.add(m[1]);
  return out;
}

const S = scan('src/core/db/schema.sql');            // 26
const D = scan('src/core/db/database.ts');           // 44
const M = scan('src/core/operations/migration.ts');  // 4
const b2de48 = new Set<string>([...D, ...M]);        // the EXACT set B2DE4 scans
const legacyAll = new Set<string>([...S, ...D, ...M]);

const manifest = JSON.parse(readFileSync(join(repo, 'src/core/sync/sync-business-schema.json'), 'utf8'));
const sync50 = new Set<string>(Object.keys(manifest.tables));

const diff = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x)).sort();
const source = (t: string) => [S.has(t) ? 'schema.sql' : null, D.has(t) ? 'database.ts' : null, M.has(t) ? 'migration.ts' : null].filter(Boolean).join('+') || '(none)';

// ── set sizes ──
// PARTNER-ITEMS: +2 primary-only tables (item_participations, item_partner_movements) → 53.
// BULK METAL V1: +2 (bulk_lot_movements synced, bulk_lot_sequences primary-only) → 55.
// STOCK-ADJUSTMENT Phase 1: +1 (stock_adjustments, synced) → 56.
// OPENING BALANCES: +1 (opening_balance_items, synced) → 57.
// B1 OPENING ACCOUNTING: +1 (opening_account_items, synced) → 58.
// PURCHASE-EDIT Phase 2: +2 primary-only tables (purchase_edits, cost_corrections) → 60.
// CONSIGNMENT D3: +1 primary-only table (supplier_credit_refunds) → 61.
// MIXED-INVOICE P1c: +1 primary-only table (customer_credit_refunds) → 62.
// CUSTOM-ORDER K2/K3a: +2 (order_deposit_applications, gold_payable_settlements, synced) → 64.
// CUSTOMER ACCOUNT B1: +1 (party_offsets, synced) → 65.
// v0.8.101 S5: +1 primary-only table (customer_credit_offsets) → 66.
// ARTIKELVARIANTEN: +1 primary-only table (product_models) → 67.
// v0.8.121 I COLLECTED: +2 primary-only tables (agent_transfer_collection, agent_share_movements) → 69.
// ADDITIONAL COSTS & ITEM HISTORY: +1 primary-only table (item_cost_entries) → 70.
// RECOVERY (§15.3): +2 lokale Tabellen (sync_mirror_dirty, sync_mirror_baseline) → 72.
ok(b2de48.size === 72, `b2de48 (database.ts ∪ migration.ts CREATE TABLE) = 72 (got ${b2de48.size})`);
// POST-PARITY R7A (PP-10) — production_inputs/production_outputs sind jetzt synchronisiert → 52.
// BULK METAL V1 — bulk_lot_movements reist mit seinem Lot → 54.
// STOCK-ADJUSTMENT Phase 1 — stock_adjustments reist zum Spiegel → 55.
// OPENING BALANCES — opening_balance_items reist zum Spiegel → 56.
// B1 OPENING ACCOUNTING — opening_account_items reist zum Spiegel → 57.
// CUSTOM-ORDER K2/K3a — order_deposit_applications, gold_payable_settlements reisen zum Spiegel → 59.
// CUSTOMER ACCOUNT B1 — party_offsets reist zum Spiegel → 60.
// RECOVERY (§15.3) — 10 Primary-only-Tabellen reisen jetzt mit → 70.
// §15.7 (FINAL RECOVERY COVERAGE): +6 → 76.
ok(sync50.size === 76, `sync50 (allowlist) = 76 (got ${sync50.size})`);

// ── sync50 − b2de48 : in the allowlist, NOT scanned by B2DE4 (all live in schema.sql) ──
const syncOnly = diff(sync50, b2de48);
const EXPECT_SYNC_ONLY = [
  'agent_transfers', 'agents', 'consignments', 'customers', 'documents', 'invoice_lines', 'invoices',
  'offer_lines', 'offers', 'orders', 'payments', 'precious_metals', 'products', 'repairs', 'tasks',
].sort();
ok(JSON.stringify(syncOnly) === JSON.stringify(EXPECT_SYNC_ONLY), `sync50 − b2de48 is the 15 schema.sql business tables (got ${JSON.stringify(syncOnly)})`);
for (const t of syncOnly) {
  ok(S.has(t) && !b2de48.has(t), `${t}: declared in schema.sql, so B2DE4 (which scans only database.ts+migration.ts) does not see it — intended`);
}
console.log(`  sync50 − b2de48 = ${syncOnly.length} (synced business tables in schema.sql, outside B2DE4's grammar scan)`);

// ── b2de48 − sync50 : scanned by B2DE4, deliberately NOT synced ──
const b2deOnly = diff(b2de48, sync50);
const EXPECT_B2DE_ONLY = [
  // MOBILE-04B2A2: `mobile_upload_receipts` is the durable cross-DB upload receipt — local/control
  // only, deliberately NEVER in the sync allowlist.
  // POST-PARITY R7A (PP-10): production_inputs/production_outputs moved INTO the allowlist (they travel
  // with their production record) — 14 → 12 here, intersection 35 → 37.
  'audit_log', 'authoritative_revisions', 'b1_applied_envelopes', 'b1_op_meta', 'b1_operations',
  'document_sequences', 'ledger_sequence', 'mobile_upload_receipts',
  // §15.7 (FINAL RECOVERY COVERAGE): Altgold, tax_payments, product_models, agent_transfer_collection reisen jetzt.
  // VAT-PERIOD-LOCK: `vat_filings` — primary-only "VAT filed" record, like tax_payments.
  // PARTNER-ITEMS: joint-purchase shares and partner item money — primary-only like vat_filings; PC2 reads there.
  // BULK METAL V1: the BM lot-number counter — primary-only like document_sequences.
  'bulk_lot_sequences',
  // PURCHASE-EDIT Phase 2: edit log and cost corrections — primary-only like vat_filings; PC2 reads there.
  // CONSIGNMENT D3: receipts on a consignor's open repayment — primary-only like cost_corrections; PC2 reads there
  // (the ledger rows and the supplier credit sync normally).
  // MIXED-INVOICE P1c: payouts on a customer's open refund — primary-only like supplier_credit_refunds; PC2 reads there.
  // ARTIKELVARIANTEN: Modell-Zuordnung je Artikel — primary-only like vat_filings; PC2 reads it via store.products.get.
  // v0.8.121 I COLLECTED: Abrechnungsart + Abzüge je Transfer und die Bewegungen des Agentenanteils — primary-only like
  // item_partner_movements; PC2 reads them via store.agents.get.
  // ADDITIONAL COSTS & ITEM HISTORY (Owner 11.12.2026): primary-only wie cost_corrections; PC2 liest über item_costs.product.get.
  // RECOVERY (§15.3, 11.12.2026): 10 bisher Primary-only-Geschäftstabellen (vat_filings, item_participations,
  // item_partner_movements, purchase_edits, cost_corrections, supplier_credit_refunds, customer_credit_refunds,
  // customer_credit_offsets, agent_share_movements, item_cost_entries) reisen jetzt über primary-mirror.ts in den Server-Log (Wiederaufbau nur aus dem Server).
  // Lokal neu: die Markierungen der Spiegelung und die Bestandsmarke — nie synchronisiert.
  'sync_mirror_dirty', 'sync_mirror_baseline',
].sort();
ok(JSON.stringify(b2deOnly) === JSON.stringify(EXPECT_B2DE_ONLY), `b2de48 − sync50 is the 11 non-synced local/control tables (got ${JSON.stringify(b2deOnly)})`);
for (const t of b2deOnly) {
  ok(b2de48.has(t) && !sync50.has(t), `${t}: declared in ${source(t)}, control-plane/local — scanned for identifier grammar but intentionally not synced`);
}
console.log(`  b2de48 − sync50 = ${b2deOnly.length} (control-plane/local tables scanned by B2DE4 but never synced)`);

// ── intersection ──
const inter = [...sync50].filter((t) => b2de48.has(t));
// STOCK-ADJUSTMENT Phase 1: stock_adjustments is declared in database.ts and synced → 40.
// OPENING BALANCES: opening_balance_items is declared in database.ts and synced → 41.
// B1 OPENING ACCOUNTING: opening_account_items is declared in database.ts and synced → 42.
// CUSTOM-ORDER K2/K3a: both new tables are declared in database.ts and synced → 44.
// CUSTOMER ACCOUNT B1: party_offsets is declared in database.ts and synced → 45.
// RECOVERY (§15.3): +10 → 55.
// §15.7 (FINAL RECOVERY COVERAGE): +6 → 61.
ok(inter.length === 61, `sync50 ∩ b2de48 = 61 (got ${inter.length})`);
ok(inter.length + syncOnly.length === 76, 'intersection + sync-only accounts for all 76 sync tables');
ok(inter.length + b2deOnly.length === 72, 'intersection + b2de-only accounts for all 72 B2DE4 tables (RECOVERY: + sync_mirror_dirty, sync_mirror_baseline)');

// ── B2DE4 is a documented grammar subset, not the sync schema ──
// (its scan excludes schema.sql on purpose; that is WHY 15 real sync tables are absent from it)
ok([...b2de48].every((t) => D.has(t) || M.has(t)), 'b2de48 is exactly the database.ts+migration.ts identifier scan (grammar subset)');
ok(syncOnly.every((t) => !b2de48.has(t)), 'the 15 schema.sql sync tables are outside B2DE4 by construction (grammar subset, not a sync-completeness gap)');

// ════════════════════════════════════════════════════════════════════════════
// The COMPLETE 50-table sync contract — every allowlist table is backed by real DDL
// AND covered by an explicit field/operation contract in the manifest.
// ════════════════════════════════════════════════════════════════════════════
let fieldTotal = 0;
for (const t of sync50) {
  const entry = manifest.tables[t];
  ok(legacyAll.has(t), `sync table ${t} is backed by real DDL (schema.sql/database.ts/migration.ts): ${source(t)}`);
  ok(Array.isArray(entry.allowed_fields) && entry.allowed_fields.length > 0, `sync table ${t} has a non-empty allowed_fields contract`);
  ok(typeof entry.record_id_field === 'string' && entry.record_id_field.length > 0, `sync table ${t} declares a record_id_field`);
  ok(Array.isArray(entry.allowed_operations) && entry.allowed_operations.length > 0, `sync table ${t} declares allowed_operations`);
  fieldTotal += entry.allowed_fields.length;
}
ok([...sync50].every((t) => !legacyAll.has(t) ? false : true), 'no sync table is missing from the real DDL');

// ── media is never in the active sync allowlist ──
for (const t of MEDIA_TABLES) ok(!sync50.has(t), `media table ${t} is NOT in the sync allowlist`);

if (fails.length) {
  console.log(`\nMEDIA03A-R3 sync-contract: ${PASS}/${PASS + FAIL} checks passed — ${FAIL} FAILED`);
  process.exit(1);
}
console.log(`MEDIA03A-R3 sync-contract: ${PASS}/${PASS} checks passed ` +
  `(sync50 backed by real DDL + field contract, ${fieldTotal} allowed_fields total; b2de48 reconciled: 35 shared, 15 schema.sql-only, 14 non-synced)`);
