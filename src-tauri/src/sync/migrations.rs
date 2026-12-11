//! M6-B1 — Additive, INACTIVE migrations for the EMBEDDED sync server DB.
//!
//! ## Scope (inactive foundation only)
//!
//! This module owns the embedded server's migration list. The runner itself is
//! NOT reimplemented here — it is the shared core from the server library
//! (`lataif_server::migrations::run_migrations`), which takes the migration list
//! as a parameter. One implementation of the versioning / checksum / drift rules,
//! two independent lists.
//!
//! The migration is purely additive and everything it creates stays **empty and
//! unread**:
//! - `canonical_records` and `operations` are created but no production path
//!   reads or writes them; there is no CAS, no authority, no bootstrap.
//! - `sync_changelog` gains three NULLable columns; existing rows keep every
//!   value they had and are never backfilled with invented revisions.
//! - `tenants` / `branches` / `users` / `user_branches` are untouched.
//!
//! ## Why `up_sql != reference_sql` here
//!
//! The shared runner builds its structural drift reference by executing
//! `reference_sql` in a throwaway **empty** in-memory database. An
//! `ALTER TABLE sync_changelog …` cannot run there (the table does not exist),
//! and matching SQLite's rewritten `sqlite_master` text for an ALTERed table
//! would be brittle. So `reference_sql` declares only the two NEW tables — they
//! are the structures worth drift-checking — while `up_sql` additionally carries
//! the three additive column adds. The adds are still applied exactly once,
//! because `schema_migrations` gates the whole migration by version.
//!
//! ## Deliberately NOT in this migration
//!
//! - `authority_epoch` on `operations`: the authority contract is not settled
//!   (M6-A4 established that single-authority is not enforceable without a
//!   shared lease). Adding the column now would imply a guarantee that does not
//!   exist. M6-B2 adds it together with the mechanism that gives it meaning.
//! - Snapshot/bootstrap tables: M6-B4.
//! - Any row insert: a migration never seeds business data (the system principal
//!   is seeded separately and idempotently in `db.rs`).

use lataif_server::migrations::Migration;

/// The embedded server's migrations, strictly ascending. Independent from the
/// standalone server's `ALL_MIGRATIONS` — different deployment, different scope.
pub const EMBEDDED_MIGRATIONS: &[Migration] = &[
    V0001_SYNC_PROTOCOL_FOUNDATION,
    V0002_PRIMARY_HOST_CONFIG,
    V0003_SERVER_CREDENTIALS,
    V0004_TENANT_TRUST_ROOTS,
    V0005_AUTHORITY_CERTIFICATES,
    V0006_AUTHORITY_TRANSFER_AND_ROOT_CUSTODY,
    V0007_DEVICE_IDENTITY_AND_ENROLLMENT_REGISTRY,
    V0008_LEGACY_INVENTORY_AND_CUTOVER_READINESS,
    V0009_SYNC_SCHEMA_AND_QUARANTINE,
    V0010_CANONICAL_REVISION_CAS,
    V0011_OPERATION_CHANGELOG_AUDIT,
    V0012_MOBILE_UPLOAD_INBOX,
    V0013_MOBILE_UPLOAD_CLAIM,
    V0014_MOBILE_RUNTIME_SCOPE,
    V0015_MOBILE_RUNTIME_SCOPE_AUDIT,
    V0016_BACKUP_LOCATION_CONFIG,
    V0017_BACKUP_RETENTION_CONFIG,
    V0018_MEDIA_GC_RUNS,
    V0019_STOCK_CHECKS,
    V0020_MOBILE_UPLOAD_RETRY,
    V0021_LEGACY_CHANGE_IDENTITY,
    V0022_LEGACY_CHANGE_GROUPS,
];

/// B2-G2 — Vorgangsgruppen im Legacy-Log (docs/ai/b2-sync-integritaet-audit.md §8.5, §15). Rein additiv:
/// `sync_changelog` bekommt group_id/group_seq/group_size (Bestand NULL = Einzelgruppe, nichts nachgetragen), und
/// `sync_group_staging` hält Teile einer noch unvollständigen Gruppe dauerhaft (überlebt Neustarts), bis alle da
/// sind; dann wandert die ganze Gruppe in EINER Transaktion in den Log. Staging wird nie automatisch gelöscht.
pub const V0022_LEGACY_CHANGE_GROUPS: Migration = Migration {
    version: 22,
    name: "legacy_change_groups",
    up_sql: V0022_SQL,
    reference_sql: V0022_REFERENCE_SQL,
};
const V0022_REFERENCE_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS sync_group_staging (
    tenant_id   TEXT NOT NULL,
    branch_id   TEXT NOT NULL,
    group_id    TEXT NOT NULL,
    group_seq   INTEGER NOT NULL,
    group_size  INTEGER NOT NULL,
    change_id   TEXT NOT NULL,
    table_name  TEXT NOT NULL,
    record_id   TEXT NOT NULL,
    action      TEXT NOT NULL,
    data        TEXT NOT NULL,
    user_id     TEXT,
    created_at  TEXT NOT NULL,
    staged_at   TEXT NOT NULL,
    group_checksum TEXT,
    PRIMARY KEY (tenant_id, change_id),
    UNIQUE (tenant_id, group_id, group_seq)
);
"#;
const V0022_SQL: &str = r#"
ALTER TABLE sync_changelog ADD COLUMN group_id TEXT;
ALTER TABLE sync_changelog ADD COLUMN group_seq INTEGER;
ALTER TABLE sync_changelog ADD COLUMN group_size INTEGER;
ALTER TABLE sync_changelog ADD COLUMN group_checksum TEXT;
CREATE INDEX IF NOT EXISTS idx_sync_changelog_group ON sync_changelog (tenant_id, group_id, group_seq) WHERE group_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS sync_group_staging (
    tenant_id   TEXT NOT NULL,
    branch_id   TEXT NOT NULL,
    group_id    TEXT NOT NULL,
    group_seq   INTEGER NOT NULL,
    group_size  INTEGER NOT NULL,
    change_id   TEXT NOT NULL,
    table_name  TEXT NOT NULL,
    record_id   TEXT NOT NULL,
    action      TEXT NOT NULL,
    data        TEXT NOT NULL,
    user_id     TEXT,
    created_at  TEXT NOT NULL,
    staged_at   TEXT NOT NULL,
    group_checksum TEXT,
    PRIMARY KEY (tenant_id, change_id),
    UNIQUE (tenant_id, group_id, group_seq)
);
"#;

/// B2-I1 — die dauerhafte Kennung einer Änderung im Legacy-Log. Die Spalte `operation_id` (v0011, bisher unbefüllt)
/// trägt die Zufalls-UUID, die der Primary beim Mitschreiben vergibt; dieser Index macht sie je Mandant eindeutig.
/// Teilindex: historische Zeilen (NULL) bleiben unberührt, nichts wird nachgetragen. Rein additiv (nur CREATE).
/// `reference_sql` ist leer wie bei jeder Änderung an der Bestandstabelle `sync_changelog` (sie gehört zu keinem
/// Migrationsschnappschuss — das Schema legt `db.rs` an); die Prüfung der Wirkung steht in `b2_i1`.
pub const V0021_LEGACY_CHANGE_IDENTITY: Migration = Migration {
    version: 21,
    name: "legacy_change_identity",
    up_sql: V0021_SQL,
    reference_sql: V0021_REFERENCE_SQL,
};
const V0021_REFERENCE_SQL: &str = "-- B2-I1: nur ein Index auf sync_changelog (Bestandstabelle, kein Schnappschuss)\n";
const V0021_SQL: &str = r#"
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_changelog_change_identity
    ON sync_changelog (tenant_id, operation_id) WHERE operation_id IS NOT NULL;
"#;

/// MOBILE-QUEUE — die Wartezeit eines wiederholbaren Handy-Auftrags.
///
/// Eine EIGENE Tabelle statt neuer Spalten an `mobile_upload_inbox`: rein additiv (kein ALTER an der
/// eingefrorenen Inbox), und rueckwaertskompatibel per Konstruktion — ein Auftrag ohne Zeile hier ist
/// sofort verarbeitbar, genau wie jeder Auftrag vor dieser Version. Pro Auftrag hoechstens eine Zeile:
/// Zahl der Fehlversuche, der naechste fruehest moegliche Versuch (Host-Uhr des Servers, RFC 3339) und
/// der letzte Fehlercode zur Diagnose. Ein Auftrag wird NIE terminal, nur weil er oft scheiterte.
pub const V0020_MOBILE_UPLOAD_RETRY: Migration = Migration {
    version: 20,
    name: "mobile_upload_retry",
    up_sql: V0020_SQL,
    reference_sql: V0020_SQL,
};
const V0020_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS mobile_upload_retry (
    tenant_id             TEXT NOT NULL,
    branch_id             TEXT NOT NULL,
    authenticated_user_id TEXT NOT NULL,
    upload_event_id       TEXT NOT NULL,
    attempt_count         INTEGER NOT NULL DEFAULT 0,
    next_attempt_at       TEXT,
    last_error_code       TEXT,
    updated_at            TEXT NOT NULL,
    PRIMARY KEY (tenant_id, branch_id, authenticated_user_id, upload_event_id),
    FOREIGN KEY (tenant_id, branch_id, authenticated_user_id, upload_event_id)
        REFERENCES mobile_upload_inbox (tenant_id, branch_id, authenticated_user_id, upload_event_id)
        ON DELETE CASCADE,
    CHECK (attempt_count >= 0),
    CHECK (last_error_code IS NULL OR LENGTH(last_error_code) <= 200)
);
"#;

/// M6-B2E — the legacy device inventory and cutover readiness.
///
/// ## The uncomfortable truth this migration is shaped around
///
/// **v0.8.23 has no stable device identity.** The §2 audit confirmed it: a client is a JWT
/// naming a user, and `/sync/push` records `user_id` and nothing else. So there is no scan,
/// no query and no heuristic that can enumerate the old device fleet. Technical completeness
/// is not merely unimplemented here — it is *impossible* against the data that exists.
///
/// Everything below therefore models an **administrative owner declaration**, not a
/// discovery. The tables are named for what they hold: an inventory the owner typed, and an
/// attestation the owner signed their name to. Nothing in this schema may ever be presented
/// as "the system found all your devices".
///
/// ## Why linking is manual
///
/// A column like `linked_device_id` is where a well-meaning future change would put
/// "matched by hostname" or "matched by last sync time". Both would be guesses presented as
/// facts, and a wrong guess here marks a device as accounted for when it is not. The column
/// exists; the automation does not, and `resolution_reason` forces a human sentence.
///
/// `up_sql == reference_sql` (only CREATEs).
pub const V0008_LEGACY_INVENTORY_AND_CUTOVER_READINESS: Migration = Migration {
    version: 8,
    name: "legacy_inventory_and_cutover_readiness",
    up_sql: V0008_SQL,
    reference_sql: V0008_SQL,
};

const V0008_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS legacy_device_inventory (
    inventory_item_id   TEXT NOT NULL PRIMARY KEY,
    tenant_id           TEXT NOT NULL,
    branch_id           TEXT NOT NULL,

    owner_label         TEXT NOT NULL,
    device_description  TEXT,
    expected_user_or_location TEXT,

    status              TEXT NOT NULL,
    -- ONLY ever set by an explicit owner decision. No IP, hostname, mDNS name, last-sync
    -- time or database copy may populate this.
    linked_device_id    TEXT,
    resolution_reason   TEXT,

    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    resolved_at         TEXT,
    created_by          TEXT,
    resolved_by         TEXT,

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
    FOREIGN KEY (linked_device_id) REFERENCES enrolled_devices(device_id) ON DELETE RESTRICT,

    CHECK (status IN ('expected','enrolled','retired','lost','excluded','unknown')),
    -- An item is only 'enrolled' because a human said which device it is.
    CHECK (status <> 'enrolled' OR linked_device_id IS NOT NULL),
    -- I4 — writing off a device needs a reason a person wrote. "lost" without a sentence is
    -- how an unaccounted machine becomes a tidy row.
    CHECK (status NOT IN ('retired','lost','excluded')
           OR (resolution_reason IS NOT NULL AND length(trim(resolution_reason)) > 0)),
    CHECK (status NOT IN ('enrolled','retired','lost','excluded') OR resolved_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_inventory_status
    ON legacy_device_inventory (tenant_id, branch_id, status);

-- A device answers for at most one inventory item. Two items pointing at one machine would
-- make the resolved count a lie.
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_linked_device_unique
    ON legacy_device_inventory (linked_device_id) WHERE linked_device_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS legacy_inventory_attestations (
    attestation_id      TEXT NOT NULL PRIMARY KEY,
    tenant_id           TEXT NOT NULL,
    branch_id           TEXT NOT NULL,

    -- Which version of the inventory was attested. An attestation that did not name one
    -- would silently keep applying to an inventory someone edited afterwards.
    inventory_revision  INTEGER NOT NULL,
    inventory_hash      TEXT NOT NULL,

    item_count          INTEGER NOT NULL,
    resolved_count      INTEGER NOT NULL,
    unresolved_count    INTEGER NOT NULL,

    attested_at         TEXT NOT NULL,
    attested_by         TEXT NOT NULL,
    -- The exact wording the owner agreed to, versioned: if the sentence ever changes, old
    -- attestations must not silently inherit the new meaning.
    statement_version   INTEGER NOT NULL,
    statement_text      TEXT NOT NULL,

    superseded_at       TEXT,

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (item_count >= 0),
    CHECK (resolved_count >= 0),
    CHECK (unresolved_count >= 0),
    CHECK (resolved_count + unresolved_count = item_count),
    -- §11 — an attestation with anything unresolved is not a completeness claim. The schema
    -- refuses to record one, so no code path can create readiness from it.
    CHECK (unresolved_count = 0),
    CHECK (inventory_revision >= 1),
    CHECK (statement_version >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_attestation_one_current
    ON legacy_inventory_attestations (tenant_id, branch_id) WHERE superseded_at IS NULL;

CREATE TABLE IF NOT EXISTS sync_cutover_state (
    tenant_id           TEXT NOT NULL,
    branch_id           TEXT NOT NULL,

    state               TEXT NOT NULL,
    inventory_revision  INTEGER NOT NULL DEFAULT 1,
    current_attestation_id TEXT,

    -- §12 — the flag that keeps this slice honest. B3/B4 owns the write path; until it
    -- exists, readiness can be reached and activation cannot.
    protocol_v4_write_path_ready INTEGER NOT NULL DEFAULT 0,

    -- §13 — legacy traffic seen AFTER an attestation. Deliberately a boolean and a
    -- timestamp, NOT a device id: legacy clients have no identity, so naming a culprit
    -- would be a fabrication.
    legacy_activity_after_attestation INTEGER NOT NULL DEFAULT 0,
    last_legacy_activity_at TEXT,

    blocked_reason      TEXT,
    updated_at          TEXT NOT NULL,
    updated_by          TEXT,

    PRIMARY KEY (tenant_id, branch_id),
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
    FOREIGN KEY (current_attestation_id)
        REFERENCES legacy_inventory_attestations(attestation_id) ON DELETE RESTRICT,

    CHECK (state IN ('legacy_open','inventory_draft','inventory_attested',
                     'enrollment_in_progress','ready_for_protocol_activation',
                     'activation_blocked')),
    -- §12 — v4_only and legacy_blackout_active are NOT valid values in this slice. They are
    -- absent from the CHECK rather than merely unused, so a future edit that wants them has
    -- to change the schema and notice this comment.
    CHECK (protocol_v4_write_path_ready IN (0, 1)),
    CHECK (legacy_activity_after_attestation IN (0, 1)),
    CHECK (state <> 'ready_for_protocol_activation' OR current_attestation_id IS NOT NULL),
    CHECK (state <> 'activation_blocked' OR blocked_reason IS NOT NULL),
    CHECK (legacy_activity_after_attestation = 0 OR last_legacy_activity_at IS NOT NULL)
);
"#;

/// M6-B3A §7 — the server-side quarantine for changelog rows that violate the business-schema
/// contract (unknown table, non-canonical / disallowed field, malformed payload). New poisoning is
/// refused at push (§6); this table holds HISTORICAL or foreign rows already in `sync_changelog` so
/// a pull can permanently withhold them and STILL advance its cursor past them — closing the
/// head-of-line DoS without ever applying, or counting as applied, a poisoned change.
///
/// Only HASHES and a redacted table name are kept — never a raw payload, never a secret, never a
/// record id in the clear. `InternalForbidden` (added to `sync_policy::INTERNAL_TABLES`): it is
/// transport bookkeeping and must never itself be synced. Deduped by `change_id` so an identical
/// re-scan bumps `occurrence_count` instead of inserting a duplicate.
///
/// `up_sql == reference_sql` (only CREATEs).
pub const V0009_SYNC_SCHEMA_AND_QUARANTINE: Migration = Migration {
    version: 9,
    name: "sync_schema_and_quarantine",
    up_sql: V0009_SQL,
    reference_sql: V0009_SQL,
};

const V0009_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS sync_change_quarantine (
    quarantine_id        TEXT NOT NULL PRIMARY KEY,
    -- sync_changelog.id of the withheld row (the dedup key; always present for a server-side scan).
    change_id            INTEGER,
    source               TEXT NOT NULL,      -- 'pull_scan'
    tenant_id            TEXT,
    branch_id            TEXT,

    -- Bounded, injection-free diagnostics ONLY. No raw payload, no cleartext record id, no secret.
    table_name_redacted  TEXT NOT NULL,
    record_id_hash       TEXT NOT NULL,
    payload_hash         TEXT NOT NULL,
    reason_code          TEXT NOT NULL,

    first_seen_at        TEXT NOT NULL,
    last_seen_at         TEXT NOT NULL,
    occurrence_count     INTEGER NOT NULL DEFAULT 1,

    state                TEXT NOT NULL DEFAULT 'open',
    resolution_note      TEXT,
    resolved_at          TEXT,

    CHECK (state IN ('open','resolved','discarded_after_review')),
    CHECK (occurrence_count >= 1),
    CHECK (state = 'open' OR resolved_at IS NOT NULL)
);

-- Idempotent re-scan: one quarantine row per changelog id. A repeated scan bumps occurrence_count.
CREATE UNIQUE INDEX IF NOT EXISTS idx_squarantine_change
    ON sync_change_quarantine (change_id) WHERE change_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_squarantine_open
    ON sync_change_quarantine (tenant_id, branch_id, state);
"#;

/// M6-B3B1 — the server-authoritative CAS engine's canonical revision store and operation ledger.
///
/// ## Why NEW tables and not an extension of v0001's `canonical_records` / `operations`
///
/// The §2 audit established that v0001 already created `canonical_records` and `operations` as the
/// inactive CAS foundation. Extending them would be the natural first choice — but it is provably
/// UNSAFE with the shared migration runner. `run_migrations` re-runs `verify_no_drift` for EVERY
/// already-applied migration on every startup (mod.rs:194-197 of the server runner), and
/// `compare_table` requires the live table's columns/indexes to EQUAL the owning migration's
/// `reference_sql` exactly (strict `!=`). Adding a single column or index to `canonical_records` or
/// `operations` would therefore make v0001's own drift check fail on the next run — and old
/// migrations must never be edited to compensate (the directive forbids it, and it would rewrite a
/// frozen checksum's meaning). So the v0001 tables are frozen. B3B1 lands its ACTIVE-design CAS
/// state as two new, self-contained tables that carry the full contract the placeholders lack
/// (`canonical_hash`, `is_tombstone` by name, `action`, `applied_revision`, `completed_at`, and a
/// GLOBAL `operation_id` uniqueness constraint). The v0001 tables are left untouched and inert.
///
/// Still INACTIVE: no route, pull path, or cutover step reads or writes these tables. Only the
/// internal `cas_engine` module and its tests touch them. `up_sql == reference_sql` (only CREATEs).
///
/// ## Name mapping (directive contract → column)
/// Canonical Entity: current_revision=`current_revision`, canonical_data=`canonical_data`,
/// is_tombstone=`is_tombstone`, last_operation_id=`last_operation_id`, canonical_hash=`canonical_hash`.
/// Operation Ledger: a TYPED principal (`principal_type` ∈ user|device|system + opaque `principal_id`,
/// no users FK — see the table comment), request_hash=`request_hash`, result_status=`result_status`.
pub const V0010_CANONICAL_REVISION_CAS: Migration = Migration {
    version: 10,
    name: "canonical_revision_cas",
    up_sql: V0010_SQL,
    reference_sql: V0010_SQL,
};

/// M6-B3B2 — the two additive server-side sinks the versioned operation protocol writes ATOMICALLY
/// with each applied CAS mutation (one changelog + one audit per applied op, in the same tx):
///   • `sync_operation_changelog` — the downstream replication feed (what changed, at which revision).
///   • `sync_operation_audit`      — who applied what (typed principal), for the audit trail.
/// The durable operation RESULT SSOT is `operation_ledger` (v0010); these do not replace it. Existing
/// v0001–v0010 tables and the legacy sync path are untouched. Additive CREATE … IF NOT EXISTS only:
/// existing DBs gain empty tables; a full-DB copy / updater recovery re-applies idempotently.
pub const V0011_OPERATION_CHANGELOG_AUDIT: Migration = Migration {
    version: 11,
    name: "operation_changelog_audit",
    up_sql: V0011_SQL,
    reference_sql: V0011_SQL,
};

/// MOBILE-04B2A1 — the durable server-side mobile-upload inbox (create-only). Server-internal
/// bookkeeping the Rust upload core writes; image BYTES live in the controlled staging root, never
/// here. Additive CREATE … IF NOT EXISTS; existing v0001–v0011 + desktop schema untouched. Both
/// tables are denylisted (sync_policy INTERNAL) — a client can never push to them.
pub const V0012_MOBILE_UPLOAD_INBOX: Migration = Migration {
    version: 12,
    name: "mobile_upload_inbox",
    up_sql: V0012_SQL,
    reference_sql: V0012_SQL,
};

const V0012_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS mobile_upload_inbox (
    tenant_id             TEXT NOT NULL,
    branch_id             TEXT NOT NULL,
    authenticated_user_id TEXT NOT NULL,
    upload_event_id       TEXT NOT NULL,
    protocol_version      INTEGER NOT NULL,
    entity_id             TEXT NOT NULL,
    mode                  TEXT NOT NULL,
    payload_hash          TEXT NOT NULL,
    metadata_json         TEXT NOT NULL,
    state                 TEXT NOT NULL DEFAULT 'accepted',
    product_id            TEXT,
    error_code            TEXT,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    PRIMARY KEY (tenant_id, branch_id, authenticated_user_id, upload_event_id),
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
    CHECK (mode IN ('collection')),
    CHECK (state IN ('accepted','processing','ready','conflict','quarantined')),
    CHECK (length(payload_hash) = 64)
);

CREATE TABLE IF NOT EXISTS mobile_upload_image (
    tenant_id             TEXT NOT NULL,
    branch_id             TEXT NOT NULL,
    authenticated_user_id TEXT NOT NULL,
    upload_event_id       TEXT NOT NULL,
    slot                  INTEGER NOT NULL,
    is_primary            INTEGER NOT NULL,
    mime                  TEXT NOT NULL,
    width                 INTEGER NOT NULL,
    height                INTEGER NOT NULL,
    byte_size             INTEGER NOT NULL,
    content_hash          TEXT NOT NULL,
    storage_key           TEXT NOT NULL,
    PRIMARY KEY (tenant_id, branch_id, authenticated_user_id, upload_event_id, slot),
    CHECK (is_primary IN (0,1)),
    CHECK (width >= 1 AND height >= 1 AND byte_size >= 1),
    CHECK (length(content_hash) = 64)
);

CREATE INDEX IF NOT EXISTS idx_mobile_upload_inbox_state
    ON mobile_upload_inbox (tenant_id, branch_id, state);

-- MOBILE-04B2A1-R1 — at most ONE active (accepted/processing/ready) job may target a given
-- product entity id, so a second event id can never race a duplicate create for the same product.
-- Terminal jobs (conflict/quarantined) release the id. Partial UNIQUE → race-safe at the DB level.
CREATE UNIQUE INDEX IF NOT EXISTS ux_mobile_upload_active_entity
    ON mobile_upload_inbox (tenant_id, branch_id, entity_id)
    WHERE state IN ('accepted','processing','ready');
"#;

// MOBILE-04B2A2 — internal per-job claim/lease so the JS/WebView worker can lease one `accepted`
// job for handoff to createProductWithMedia. A SEPARATE, self-contained table (not ALTERs on the
// inbox) so its canonical schema is drift-checkable exactly like every other migration. INTERNAL /
// denylisted; no route, no sync. A `processing` inbox row has exactly one claim row (PK-bound);
// terminal states have none. `ON DELETE CASCADE` keeps a claim from outliving its inbox row.
pub const V0013_MOBILE_UPLOAD_CLAIM: Migration = Migration {
    version: 13,
    name: "mobile_upload_claim",
    up_sql: V0013_SQL,
    reference_sql: V0013_SQL,
};
const V0013_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS mobile_upload_claim (
    tenant_id             TEXT NOT NULL,
    branch_id             TEXT NOT NULL,
    authenticated_user_id TEXT NOT NULL,
    upload_event_id       TEXT NOT NULL,
    claim_token           TEXT NOT NULL,
    claimant_instance_id  TEXT NOT NULL,
    lease_until           TEXT NOT NULL,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    PRIMARY KEY (tenant_id, branch_id, authenticated_user_id, upload_event_id),
    FOREIGN KEY (tenant_id, branch_id, authenticated_user_id, upload_event_id)
        REFERENCES mobile_upload_inbox (tenant_id, branch_id, authenticated_user_id, upload_event_id)
        ON DELETE CASCADE
);
"#;

// MOBILE-04B2A3 — the canonical runtime-scope binding SSOT. An explicit, owner-configured binding of
// (tenant_id, branch_id) to THIS server/install (server_instance_id = the install id). It is the only
// trusted runtime source of the mobile pipeline's scope: the fixed compile-time constants are NEVER a
// productive source, and no first-writer/first-login auto-binding is permitted. INTERNAL / denylisted;
// no route, no sync. History is preserved (each rebind supersedes the prior active row and bumps
// binding_revision), while a PARTIAL UNIQUE INDEX enforces exactly one `active` binding per install.
pub const V0014_MOBILE_RUNTIME_SCOPE: Migration = Migration {
    version: 14,
    name: "mobile_runtime_scope",
    up_sql: V0014_SQL,
    reference_sql: V0014_SQL,
};
const V0014_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS mobile_runtime_scope (
    server_instance_id TEXT    NOT NULL,
    binding_revision   INTEGER NOT NULL,
    tenant_id          TEXT    NOT NULL,
    branch_id          TEXT    NOT NULL,
    configured_by      TEXT    NOT NULL,
    configured_at      TEXT    NOT NULL,
    status             TEXT    NOT NULL,
    PRIMARY KEY (server_instance_id, binding_revision),
    CHECK (binding_revision >= 1),
    CHECK (status IN ('active','superseded'))
);
CREATE UNIQUE INDEX IF NOT EXISTS mobile_runtime_scope_one_active
    ON mobile_runtime_scope (server_instance_id) WHERE status = 'active';
"#;

// MOBILE-04B2A5-R1 §3 — the canonical, append-only audit sink for administrative runtime-scope
// configuration events. There is no pre-existing server-config audit SSOT (sync_operation_audit is
// the operation-protocol's own sink), so this is the smallest additive internal table. Exactly one
// row per successful configure/rebind, written in the SAME BEGIN IMMEDIATE tx as the binding change.
// It records WHO (verified owner id), WHAT (old→new tenant/branch + revision) and the RESULT — never
// a password/secret/hash/token. INTERNAL / denylisted; no route, no sync.
pub const V0015_MOBILE_RUNTIME_SCOPE_AUDIT: Migration = Migration {
    version: 15,
    name: "mobile_runtime_scope_audit",
    up_sql: V0015_SQL,
    reference_sql: V0015_SQL,
};
const V0015_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS mobile_runtime_scope_audit (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    server_instance_id  TEXT    NOT NULL,
    old_tenant_id       TEXT,
    old_branch_id       TEXT,
    old_binding_revision INTEGER,
    new_tenant_id       TEXT    NOT NULL,
    new_branch_id       TEXT    NOT NULL,
    new_binding_revision INTEGER NOT NULL,
    verified_owner_id   TEXT    NOT NULL,
    result              TEXT    NOT NULL,
    created_at          TEXT    NOT NULL,
    CHECK (result IN ('configured','rebound'))
);
"#;

/// BACKUP-LOCATION — owner-configurable backup root. A single row per tenant holds the chosen absolute
/// path; NO row means "use the default `<app_data_dir>/backups`". Reset-to-default deletes the row. Lives
/// in the CONFIG DB (control-plane) so it is never synced and is readable by the boot path (read-only)
/// before any server starts. `up_sql == reference_sql` (only a CREATE).
pub const V0016_BACKUP_LOCATION_CONFIG: Migration = Migration {
    version: 16,
    name: "backup_location_config",
    up_sql: V0016_SQL,
    reference_sql: V0016_SQL,
};
const V0016_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS backup_location_config (
    tenant_id        TEXT NOT NULL PRIMARY KEY,
    backup_root_path TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    updated_by       TEXT
);
"#;

/// BACKUP-RETENTION — owner-configurable "keep last N complete snapshots". One row per tenant; NO row means
/// retention is DISABLED (nothing is ever auto-deleted before explicit activation). Control-plane, never
/// synced. `up_sql == reference_sql` (only a CREATE).
pub const V0017_BACKUP_RETENTION_CONFIG: Migration = Migration {
    version: 17,
    name: "backup_retention_config",
    up_sql: V0017_SQL,
    reference_sql: V0017_SQL,
};
const V0017_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS backup_retention_config (
    tenant_id  TEXT NOT NULL PRIMARY KEY,
    enabled    INTEGER NOT NULL,
    keep_count INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT
);
"#;

// MEDIA-ROOT-GC — audit trail for owner-triggered media-root garbage-collection runs (control-plane; local
// host state, never synced). Filesystem quarantine is the source of truth for recovery; this is the audit log.
pub const V0018_MEDIA_GC_RUNS: Migration = Migration {
    version: 18,
    name: "media_gc_runs",
    up_sql: V0018_SQL,
    reference_sql: V0018_SQL,
};
const V0018_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS media_gc_runs (
    run_id      TEXT NOT NULL PRIMARY KEY,
    state       TEXT NOT NULL,
    quarantined INTEGER NOT NULL DEFAULT 0,
    purged      INTEGER NOT NULL DEFAULT 0,
    moved_back  INTEGER NOT NULL DEFAULT 0,
    retained    INTEGER NOT NULL DEFAULT 0,
    failed      INTEGER NOT NULL DEFAULT 0,
    error_code  TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    CHECK (state IN ('planned','quarantined','completed','partial','failed'))
);
"#;

// MOBILE-I1 — the ONE stock-check contract, shared by every surface.
//
// ## Why it lives in the server database
//
// The business database (`lataif.db`) is owned by sql.js in the renderer, which persists by
// exporting its whole in-memory image over the file. Any row Rust wrote there would be erased by
// the next renderer save — silently, and only sometimes. So a table both surfaces can WRITE cannot
// live there. It lives here, and Mobile (`/api/stock-checks`) and Desktop (Tauri command) reach it
// through the same Rust core: one table, no copying, no drain, no reconciliation.
//
// ## Why every check is a row
//
// A stock check is an EVENT — "at this moment, a human looked for this item and found it (or did
// not)". Overwriting the previous verdict would destroy exactly the fact an inventory needs: that
// it was missing at 10:00 and present at 15:00. `latest` is therefore a QUERY over this history,
// never a mutable column.
//
// ## What this table deliberately cannot do
//
// It holds no quantity, no price, no stock status and no reference to a lot or a movement. A check
// records an observation; correcting inventory is a separate, deliberate ERP action. Nothing here
// can be joined into a balance by accident.
//
// `request_id` exists so a double tap or an offline retry re-sends the SAME check instead of
// inventing a second one; a genuinely new check simply carries a new id. NULL is allowed and, per
// SQLite's UNIQUE semantics, never collides — an un-keyed check is always a new event.
//
// `up_sql == reference_sql` (only CREATEs).
pub const V0019_STOCK_CHECKS: Migration = Migration {
    version: 19,
    name: "stock_checks",
    up_sql: V0019_SQL,
    reference_sql: V0019_SQL,
};
const V0019_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS stock_checks (
    check_id        TEXT NOT NULL PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    branch_id       TEXT NOT NULL,
    product_id      TEXT NOT NULL,

    status          TEXT NOT NULL,
    notes           TEXT,

    checked_at      TEXT NOT NULL,
    checked_by      TEXT,
    checked_by_name TEXT,
    source          TEXT NOT NULL,

    request_id      TEXT,
    created_at      TEXT NOT NULL,

    CHECK (status IN ('available','not_available')),
    CHECK (source IN ('mobile','desktop')),
    CHECK (notes IS NULL OR LENGTH(notes) <= 500)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_checks_request
    ON stock_checks (tenant_id, request_id);
CREATE INDEX IF NOT EXISTS idx_stock_checks_product
    ON stock_checks (tenant_id, branch_id, product_id, checked_at DESC);
"#;

const V0011_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS sync_operation_changelog (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id      TEXT NOT NULL,
    branch_id      TEXT NOT NULL,
    table_name     TEXT NOT NULL,
    record_id      TEXT NOT NULL,
    action         TEXT NOT NULL,
    revision       INTEGER NOT NULL,
    canonical_hash TEXT NOT NULL,
    is_tombstone   INTEGER NOT NULL DEFAULT 0,
    operation_id   TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
    CHECK (action IN ('insert', 'update', 'delete', 'recreate')),
    CHECK (revision >= 1),
    CHECK (is_tombstone IN (0, 1)),
    CHECK (length(canonical_hash) = 64)
);

CREATE INDEX IF NOT EXISTS idx_sync_op_changelog_scope
    ON sync_operation_changelog (tenant_id, branch_id, table_name, record_id);

CREATE TABLE IF NOT EXISTS sync_operation_audit (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id     TEXT NOT NULL,
    tenant_id        TEXT NOT NULL,
    branch_id        TEXT NOT NULL,
    principal_type   TEXT NOT NULL,
    principal_id     TEXT NOT NULL,
    table_name       TEXT NOT NULL,
    record_id        TEXT NOT NULL,
    action           TEXT NOT NULL,
    applied_revision INTEGER NOT NULL,
    created_at       TEXT NOT NULL,
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
    CHECK (principal_type IN ('user', 'device', 'system')),
    CHECK (action IN ('insert', 'update', 'delete', 'recreate')),
    CHECK (applied_revision >= 1)
);

CREATE INDEX IF NOT EXISTS idx_sync_op_audit_op
    ON sync_operation_audit (operation_id);
"#;

const V0010_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS canonical_entities (
    tenant_id         TEXT NOT NULL,
    branch_id         TEXT NOT NULL,
    table_name        TEXT NOT NULL,
    record_id         TEXT NOT NULL,

    current_revision  INTEGER NOT NULL,
    canonical_data    TEXT NOT NULL,
    is_tombstone      INTEGER NOT NULL DEFAULT 0,
    last_operation_id TEXT NOT NULL,
    canonical_hash    TEXT NOT NULL,

    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,

    PRIMARY KEY (tenant_id, branch_id, table_name, record_id),

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (current_revision >= 1),
    CHECK (is_tombstone IN (0, 1)),
    CHECK (length(canonical_hash) = 64)
);

CREATE INDEX IF NOT EXISTS idx_canonical_entities_table
    ON canonical_entities (tenant_id, branch_id, table_name);

CREATE TABLE IF NOT EXISTS operation_ledger (
    operation_id      TEXT NOT NULL PRIMARY KEY,
    tenant_id         TEXT NOT NULL,
    branch_id         TEXT NOT NULL,

    -- M6-B3B1A — a TYPED principal, deliberately NOT a users foreign key. A device principal has no
    -- users row (a device is not an artificial user, and several devices may belong to one user); a
    -- system principal is not a device. The route authenticates and classifies the principal before
    -- the engine sees it — here it is only recorded and folded into the request hash.
    principal_type    TEXT NOT NULL,
    principal_id      TEXT NOT NULL,

    table_name        TEXT NOT NULL,
    record_id         TEXT NOT NULL,
    action            TEXT NOT NULL,

    base_revision     INTEGER NOT NULL,
    request_hash      TEXT NOT NULL,

    result_status     TEXT NOT NULL,
    applied_revision  INTEGER,
    result_json       TEXT NOT NULL,

    created_at        TEXT NOT NULL,
    completed_at      TEXT NOT NULL,

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (principal_type IN ('user', 'device', 'system')),
    CHECK (length(principal_id) >= 1),
    CHECK (action IN ('insert', 'update', 'delete')),
    CHECK (base_revision >= 0),
    CHECK (length(request_hash) = 64),
    CHECK (result_status IN ('applied', 'conflict')),
    CHECK (applied_revision IS NULL OR applied_revision >= 1)
);

CREATE INDEX IF NOT EXISTS idx_operation_ledger_record
    ON operation_ledger (tenant_id, branch_id, table_name, record_id);
"#;

/// M6-B2D — the device registry: who is allowed to be a client of this tenant.
///
/// ## Why a registry at all
///
/// The §2 audit found that a client's only identity is its JWT claims — a bearer token
/// naming a *user*. Two machines with one login are indistinguishable. This is the server's
/// side of fixing that: a row per device, keyed by a public key the device can prove it
/// holds.
///
/// ## Why the public key lives here and the private key does not
///
/// Copy this database and you get every device's public key, every certificate, every
/// state — and the ability to impersonate exactly none of them. That is the same separation
/// as `sync_install_id.key` and `sync_tenant_root.key`, one level further down.
///
/// `up_sql == reference_sql` (only CREATEs).
pub const V0007_DEVICE_IDENTITY_AND_ENROLLMENT_REGISTRY: Migration = Migration {
    version: 7,
    name: "device_identity_and_enrollment_registry",
    up_sql: V0007_SQL,
    reference_sql: V0007_SQL,
};

const V0007_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS enrolled_devices (
    device_id           TEXT NOT NULL PRIMARY KEY,
    tenant_id           TEXT NOT NULL,
    branch_id           TEXT NOT NULL,
    install_id          TEXT NOT NULL,
    device_public_key   TEXT NOT NULL,
    device_label        TEXT,

    device_role         TEXT NOT NULL,
    capabilities        TEXT NOT NULL,
    protocol_min        INTEGER NOT NULL,
    protocol_max        INTEGER NOT NULL,

    state               TEXT NOT NULL,
    active_certificate_serial TEXT,

    created_at          TEXT NOT NULL,
    enrolled_at         TEXT,
    last_seen_at        TEXT,
    revoked_at          TEXT,
    retired_at          TEXT,

    created_by          TEXT,
    revoked_by          TEXT,
    retired_by          TEXT,

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (state IN ('pending','active','revoked','retired','compromised',
                     'reenrollment_required')),
    CHECK (protocol_min >= 1),
    CHECK (protocol_max >= protocol_min),
    -- Every terminal state records when it happened.
    CHECK (state <> 'active'   OR (enrolled_at IS NOT NULL
                                   AND active_certificate_serial IS NOT NULL)),
    CHECK (state <> 'revoked'  OR revoked_at IS NOT NULL),
    CHECK (state <> 'retired'  OR retired_at IS NOT NULL),
    CHECK (state <> 'compromised' OR revoked_at IS NOT NULL)
);

-- One public key belongs to one device, tenant-wide. Two rows sharing a key would mean two
-- "devices" that can each satisfy the other's proof-of-possession.
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_public_key_unique
    ON enrolled_devices (tenant_id, device_public_key);

CREATE INDEX IF NOT EXISTS idx_device_install
    ON enrolled_devices (tenant_id, install_id);

CREATE TABLE IF NOT EXISTS device_certificates (
    certificate_serial  TEXT NOT NULL PRIMARY KEY,
    device_id           TEXT NOT NULL,
    tenant_id           TEXT NOT NULL,
    branch_id           TEXT NOT NULL,
    install_id          TEXT NOT NULL,
    device_public_key   TEXT NOT NULL,

    authority_id        TEXT NOT NULL,
    authority_epoch     INTEGER NOT NULL,
    root_key_id         TEXT NOT NULL,
    root_generation     INTEGER NOT NULL,

    -- The complete signed certificate, verbatim. The columns are an index over it, never
    -- the source of truth — every check re-derives from this blob.
    certificate         TEXT NOT NULL,
    payload_hash        TEXT NOT NULL,
    previous_certificate_serial TEXT,

    status              TEXT NOT NULL,
    issued_at           TEXT NOT NULL,
    issued_by           TEXT,
    created_at          TEXT NOT NULL,
    revoked_at          TEXT,

    FOREIGN KEY (device_id) REFERENCES enrolled_devices(device_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,

    CHECK (status IN ('active','superseded','revoked','retired','compromised')),
    CHECK (authority_epoch >= 1),
    CHECK (root_generation >= 1),
    CHECK (status NOT IN ('revoked','compromised') OR revoked_at IS NOT NULL)
);

-- At most ONE active certificate per device. Enforced by the DB rather than by a function a
-- later refactor can drop: "a device has one current identity" is an invariant.
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_cert_one_active
    ON device_certificates (device_id) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_device_cert_device
    ON device_certificates (device_id, status);

CREATE TABLE IF NOT EXISTS device_enrollment_requests (
    request_id          TEXT NOT NULL PRIMARY KEY,
    device_id           TEXT NOT NULL,
    install_id          TEXT NOT NULL,
    device_public_key   TEXT NOT NULL,
    request_hash        TEXT NOT NULL,

    requested_tenant_id TEXT NOT NULL,
    requested_branch_id TEXT NOT NULL,
    requested_role      TEXT NOT NULL,
    requested_capabilities TEXT NOT NULL,
    protocol_min        INTEGER NOT NULL,
    protocol_max        INTEGER NOT NULL,

    state               TEXT NOT NULL,
    issued_certificate_serial TEXT,

    created_at          TEXT NOT NULL,
    imported_at         TEXT NOT NULL,
    decided_at          TEXT,
    decided_by          TEXT,
    decision_reason     TEXT,

    CHECK (state IN ('imported','approved','rejected','superseded')),
    CHECK (state <> 'approved' OR (decided_at IS NOT NULL
                                   AND issued_certificate_serial IS NOT NULL)),
    CHECK (state <> 'rejected' OR decided_at IS NOT NULL)
);

-- A request nonce is used once. Re-importing the same request bytes is idempotent by
-- request_id; a DIFFERENT request reusing a nonce is a replay and the index refuses it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_enrollment_request_hash
    ON device_enrollment_requests (request_hash);

CREATE TABLE IF NOT EXISTS device_revocations (
    device_id       TEXT NOT NULL,
    certificate_serial TEXT NOT NULL,
    tenant_id       TEXT NOT NULL,
    reason_code     TEXT NOT NULL,
    reason          TEXT,
    revoked_at      TEXT NOT NULL,
    revoked_by      TEXT NOT NULL,

    PRIMARY KEY (device_id, certificate_serial),
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,

    CHECK (reason_code IN ('revoked','retired','compromised','reenrolled'))
);
"#;

/// M6-B2C4 — the two-phase authority transfer and the custody of the private root.
///
/// ## The gap this closes
///
/// Until now `issue_transfer` superseded the source certificate and inserted the target's
/// as active in one step, on the SOURCE machine. Two things were wrong with that. The
/// target got an authority it could not use, because the certificate is a *statement about*
/// the root key, not the key itself — the signing ability never moved. And the handover had
/// no point of no return: there was no state in which the source had stopped and the target
/// had not yet started, which is exactly the state a crash lands in.
///
/// So: custody of the private root becomes an explicit, tracked thing, and the transfer
/// becomes two phases with a commit in between.
///
/// ## Why `confirmation_level` is a column and not a boolean
///
/// The target proves it imported the package by returning an HMAC over the receipt secret
/// that came *inside* the package. That proves decryption and protocol-conforming import.
/// It does NOT prove a device identity — there is no device keypair in this slice, so the
/// only thing the target holds is a secret we handed it. Calling that "attested" would be a
/// lie told by a column name, so the only value this column may hold is
/// `locally_confirmed_not_device_attested`, and the CHECK constraint keeps it that way.
///
/// `up_sql == reference_sql` (only CREATEs).
pub const V0006_AUTHORITY_TRANSFER_AND_ROOT_CUSTODY: Migration = Migration {
    version: 6,
    name: "authority_transfer_and_root_custody",
    up_sql: V0006_SQL,
    reference_sql: V0006_SQL,
};

const V0006_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS authority_transfers (
    transfer_id            TEXT NOT NULL PRIMARY KEY,
    tenant_id              TEXT NOT NULL,
    branch_id              TEXT NOT NULL,

    source_authority_id    TEXT NOT NULL,
    target_authority_id    TEXT NOT NULL,
    source_install_id      TEXT NOT NULL,
    target_install_id      TEXT NOT NULL,

    root_key_id            TEXT NOT NULL,
    root_generation        INTEGER NOT NULL,

    -- The target's certificate, signed at issue time but NOT active anywhere until the
    -- target activates it. Kept verbatim so it can be re-verified from scratch.
    target_certificate     TEXT NOT NULL,
    target_certificate_hash TEXT NOT NULL,

    -- Commitments only. The secrets themselves never travel in the package.
    commit_secret_hash     TEXT NOT NULL,
    abort_secret_hash      TEXT NOT NULL,

    -- Sealed under a key derived from the tenant root, so a crash can resume but a stolen
    -- DB file cannot commit. NULL on the target, which never holds these.
    sealed_commit_secret   TEXT,
    sealed_commit_nonce    TEXT,
    sealed_abort_secret    TEXT,
    sealed_abort_nonce     TEXT,

    -- The TARGET's counterpart, sealed under the pending root seed it just imported. §11
    -- requires the receipt to survive a crash and be re-exportable; keeping the receipt
    -- secret only in memory would mean a target that crashed between import and receipt
    -- could never confirm, and the transfer would be stuck with no way forward but abort.
    -- NULL on the source, which never holds this.
    sealed_receipt_secret  TEXT,
    sealed_receipt_nonce   TEXT,

    state                  TEXT NOT NULL,
    confirmation_level     TEXT,

    created_at             TEXT NOT NULL,
    imported_at            TEXT,
    confirmed_at           TEXT,
    committed_at           TEXT,
    activated_at           TEXT,
    aborted_at             TEXT,

    created_by             TEXT,
    confirmed_by           TEXT,
    committed_by           TEXT,

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (state IN ('issued_pending', 'target_imported', 'target_confirmed',
                     'committed', 'target_activated', 'aborted', 'invalid')),
    CHECK (root_generation >= 1),
    -- The one honest value. See the doc comment: a receipt made with a secret we shipped
    -- inside the package cannot attest a device, and a column must not claim it does.
    CHECK (confirmation_level IS NULL
           OR confirmation_level = 'locally_confirmed_not_device_attested'),
    -- Source and target must be different machines. A transfer to oneself would retire the
    -- only custody and hand it back to the same install — a no-op that ends in no signer.
    CHECK (source_install_id <> target_install_id),
    -- Every terminal state records when it happened.
    CHECK (state <> 'committed'        OR committed_at IS NOT NULL),
    CHECK (state <> 'target_activated' OR activated_at IS NOT NULL),
    CHECK (state <> 'aborted'          OR aborted_at   IS NOT NULL),
    -- A confirmed transfer must carry both the receipt's timestamp and its honest level.
    CHECK (state NOT IN ('target_confirmed', 'committed', 'target_activated')
           OR (confirmed_at IS NOT NULL AND confirmation_level IS NOT NULL))
);

-- At most ONE transfer in flight per tenant/branch. Two concurrent handovers would each
-- retire the source and each hand custody to a different target.
CREATE UNIQUE INDEX IF NOT EXISTS idx_transfer_one_in_flight
    ON authority_transfers (tenant_id, branch_id)
    WHERE state IN ('issued_pending', 'target_imported', 'target_confirmed', 'committed');

CREATE INDEX IF NOT EXISTS idx_transfer_target
    ON authority_transfers (target_install_id, state);

CREATE TABLE IF NOT EXISTS root_custody (
    tenant_id     TEXT NOT NULL,
    root_key_id   TEXT NOT NULL,
    root_generation INTEGER NOT NULL,
    install_id    TEXT NOT NULL,
    -- NULL for the founding custody, which no transfer created.
    transfer_id   TEXT,
    state         TEXT NOT NULL,

    created_at    TEXT NOT NULL,
    activated_at  TEXT,
    retired_at    TEXT,
    aborted_at    TEXT,

    PRIMARY KEY (tenant_id, root_key_id, install_id),
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (transfer_id) REFERENCES authority_transfers(transfer_id) ON DELETE RESTRICT,

    CHECK (state IN ('source_active', 'target_pending', 'target_active',
                     'source_retired', 'aborted', 'invalid')),
    CHECK (root_generation >= 1),
    CHECK (state NOT IN ('source_active', 'target_active') OR activated_at IS NOT NULL),
    CHECK (state <> 'source_retired' OR retired_at IS NOT NULL),
    CHECK (state <> 'aborted'        OR aborted_at IS NOT NULL),
    -- A pending or aborted target custody exists only because a transfer created it.
    CHECK (state NOT IN ('target_pending', 'target_active') OR transfer_id IS NOT NULL)
);

-- "Höchstens eine lokal aktive Custody pro Tenant", enforced by the DB rather than by a
-- function that a later refactor can quietly drop. Both signing states count: the whole
-- point of source_retired / target_pending is that they are NOT this.
CREATE UNIQUE INDEX IF NOT EXISTS idx_custody_one_active
    ON root_custody (tenant_id)
    WHERE state IN ('source_active', 'target_active');
"#;

/// M6-B2A4 — the credential state of every embedded-server login.
///
/// ## Why a table and not columns on `users`
///
/// §3 allows either. A separate table wins twice: adding columns to `users` would need
/// `ALTER TABLE`, which cannot run in the drift reference's empty in-memory DB (the
/// `up_sql != reference_sql` dance of v0001), and — more importantly — the ABSENCE of a
/// row here is a meaningful, fail-closed answer. A login with no credential row is
/// `unprovisioned`, so a user that predates this migration, or one inserted by a path we
/// forgot, is refused rather than silently trusted.
///
/// ## What it fixes
///
/// `init_database` seeded `admin@lataif.com` / `admin` as owner of tenant-1/branch-main
/// into every empty server DB, and nothing in the application could ever change it
/// (`/auth/login` only reads, `/auth/register` was removed in B2A1, `users` is not a
/// synced table). So the "owner authorization" of M6-B2A1/B2A2 — and `/auth/login`'s
/// owner JWT, which unlocks `/sync/push` for anyone on the Wi-Fi — rested on a constant
/// printed in the source. This table is where that stops being true.
///
/// `up_sql == reference_sql` (only CREATEs).
pub const V0003_SERVER_CREDENTIALS: Migration = Migration {
    version: 3,
    name: "server_credentials",
    up_sql: V0003_SQL,
    reference_sql: V0003_SQL,
};

const V0003_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS server_credentials (
    user_id             TEXT NOT NULL PRIMARY KEY,
    credential_state    TEXT NOT NULL,
    password_changed_at TEXT,
    provisioned_at      TEXT,
    provisioned_by      TEXT,
    -- Audit only: WHY this row was classified as it was. Never an authorization input.
    classified_reason   TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,

    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,

    CHECK (credential_state IN ('unprovisioned', 'active', 'disabled', 'recovery_required')),
    -- An active credential must record when its password was last set. A row claiming
    -- 'active' with no such moment is a row nobody deliberately created.
    CHECK (credential_state <> 'active' OR password_changed_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_server_credentials_state
    ON server_credentials (credential_state);
"#;

/// M6-B2B — the tenant's trust root: the PUBLIC half only.
///
/// The private Ed25519 key lives in `sync_tenant_root.key` in the primary's app data
/// dir and **never** enters this database. That separation is the whole point: a copied
/// or restored server DB carries every public record here and still cannot sign a single
/// certificate. It is the same reasoning as `sync_install_id.key` (M6-B2A), one level up
/// — install id proves *which machine*, the root key proves *which tenant authority*.
///
/// `up_sql == reference_sql` (only CREATEs).
pub const V0004_TENANT_TRUST_ROOTS: Migration = Migration {
    version: 4,
    name: "tenant_trust_roots",
    up_sql: V0004_SQL,
    reference_sql: V0004_SQL,
};

const V0004_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS tenant_trust_roots (
    tenant_id    TEXT NOT NULL,
    root_key_id  TEXT NOT NULL,
    public_key   TEXT NOT NULL,
    fingerprint  TEXT NOT NULL,
    generation   INTEGER NOT NULL,
    state        TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    activated_at TEXT,
    rotated_at   TEXT,
    revoked_at   TEXT,
    created_by   TEXT,

    PRIMARY KEY (tenant_id, root_key_id),
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,

    CHECK (state IN ('active', 'rotated', 'revoked', 'lost', 'compromised')),
    CHECK (generation >= 1),
    -- An active root MUST have been activated; a revoked one MUST record when.
    CHECK (state <> 'active'  OR activated_at IS NOT NULL),
    CHECK (state <> 'revoked' OR revoked_at IS NOT NULL)
);

-- At most ONE active root per tenant. Enforced by the DB, not by code: "höchstens eine
-- aktive Root pro Tenant" is an invariant, and an invariant that only lives in a
-- function is one refactor away from being gone.
CREATE UNIQUE INDEX IF NOT EXISTS idx_trust_root_one_active
    ON tenant_trust_roots (tenant_id) WHERE state = 'active';

-- A generation is claimed once per tenant, whatever became of it later.
CREATE UNIQUE INDEX IF NOT EXISTS idx_trust_root_generation
    ON tenant_trust_roots (tenant_id, generation);
"#;

/// M6-B2C — authority certificates and their revocations.
///
/// A certificate is a statement signed by the tenant root: "installation X is the
/// authority for tenant/branch at epoch N". It is stored complete and verbatim so it can
/// be re-verified from scratch at any time — we never trust the parsed columns, they are
/// only an index over the signed blob.
///
/// Deliberately **no expiry**: the shop must keep working offline. A certificate ends by
/// being superseded or revoked, never by a clock.
///
/// `up_sql == reference_sql` (only CREATEs).
pub const V0005_AUTHORITY_CERTIFICATES: Migration = Migration {
    version: 5,
    name: "authority_certificates",
    up_sql: V0005_SQL,
    reference_sql: V0005_SQL,
};

const V0005_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS authority_certificates (
    certificate_serial   TEXT NOT NULL PRIMARY KEY,
    tenant_id            TEXT NOT NULL,
    branch_id            TEXT NOT NULL,
    root_key_id          TEXT NOT NULL,
    root_generation      INTEGER NOT NULL,

    authority_id         TEXT NOT NULL,
    authority_epoch      INTEGER NOT NULL,
    server_instance_id   TEXT NOT NULL,
    primary_host_id      TEXT NOT NULL,
    previous_authority_id TEXT,

    -- The complete signed certificate (payload + signature), verbatim.
    certificate          TEXT NOT NULL,
    payload_hash         TEXT NOT NULL,

    status               TEXT NOT NULL,
    issued_at            TEXT NOT NULL,
    issued_by            TEXT,
    created_at           TEXT NOT NULL,
    revoked_at           TEXT,

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (status IN ('active', 'superseded', 'revoked', 'recovery_pending')),
    CHECK (authority_epoch >= 1),
    CHECK (root_generation >= 1),
    CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);

-- At most ONE active authority per tenant/branch in THIS database. Note precisely what
-- this does and does not buy: it is a file-local constraint. Two partitioned servers
-- each hold their own DB and each can satisfy it (M6-A4 §1). It prevents local
-- contradiction, not distributed split-brain.
CREATE UNIQUE INDEX IF NOT EXISTS idx_authority_one_active
    ON authority_certificates (tenant_id, branch_id) WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS idx_authority_id_unique
    ON authority_certificates (authority_id);

CREATE INDEX IF NOT EXISTS idx_authority_epoch
    ON authority_certificates (tenant_id, branch_id, authority_epoch);

CREATE TABLE IF NOT EXISTS authority_revocations (
    authority_id  TEXT NOT NULL PRIMARY KEY,
    tenant_id     TEXT NOT NULL,
    branch_id     TEXT NOT NULL,
    reason        TEXT,
    revoked_at    TEXT NOT NULL,
    revoked_by    TEXT NOT NULL,

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT
);
"#;

/// M6-B2A — records WHICH installation this server DB belongs to and what role it was
/// explicitly configured for. Deliberately NOT carrying `authority_epoch` or any
/// certificate: the authority contract is M6-B2C, and a column here would imply a
/// guarantee that does not exist yet (M6-A4: single-authority is not enforceable
/// without a shared lease).
///
/// `up_sql == reference_sql` here (unlike v0001) — it only creates a new table, so the
/// drift reference runs cleanly in an empty in-memory database.
pub const V0002_PRIMARY_HOST_CONFIG: Migration = Migration {
    version: 2,
    name: "primary_host_config",
    up_sql: V0002_SQL,
    reference_sql: V0002_SQL,
};

const V0002_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS primary_host_config (
    tenant_id          TEXT NOT NULL,
    branch_id          TEXT NOT NULL,
    primary_host_id    TEXT,
    server_instance_id TEXT,
    mode               TEXT NOT NULL,
    configured_at      TEXT NOT NULL,
    configured_by      TEXT,
    state              TEXT NOT NULL,

    -- M6-B2A2 — Audit des LEGACY-HINWEISES, der zu dieser Zeile fuehrte. Bewusst
    -- getrennt von der Rolle: der Hinweis stammt aus kopierbaren Quellen (localStorage,
    -- Changelog-Historie) und ist deshalb nie eine Autorisierung, nur eine Spur.
    legacy_mode        TEXT,
    legacy_setup_done  INTEGER,
    legacy_has_served  INTEGER,
    adopted_at         TEXT,
    adopted_by         TEXT,

    PRIMARY KEY (tenant_id, branch_id),

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (mode IN ('unconfigured', 'primary', 'client', 'legacy_pending')),
    -- `state` spiegelt den zuletzt geschriebenen `mode`. Der EFFEKTIVE Zustand (inkl.
    -- read_only bei Instance-Mismatch) wird nie gespeichert, sondern bei jedem Start aus
    -- mode + Install-ID neu aufgeloest — eine gespeicherte Kopie waere sonst genau das,
    -- was man mitkopieren kann.
    CHECK (state IN ('unconfigured', 'primary', 'client', 'legacy_pending')),
    -- A primary MUST be bound to a concrete installation. Without that binding a copied
    -- DB could call itself primary purely on the strength of its own contents.
    CHECK (mode <> 'primary' OR server_instance_id IS NOT NULL),
    -- A pending legacy hint must NOT carry a binding — that is the whole point: it has
    -- not been adopted yet.
    CHECK (mode <> 'legacy_pending' OR server_instance_id IS NULL)
);
"#;

pub const V0001_SYNC_PROTOCOL_FOUNDATION: Migration = Migration {
    version: 1,
    name: "sync_protocol_foundation",
    up_sql: UP_SQL,
    reference_sql: REFERENCE_SQL,
};

/// Structural reference for drift detection: the two new tables only.
/// MUST stay byte-identical to the corresponding part of `UP_SQL` — asserted by
/// `tests::reference_sql_is_the_new_table_prefix_of_up_sql`.
const REFERENCE_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS canonical_records (
    tenant_id         TEXT NOT NULL,
    branch_id         TEXT NOT NULL,
    table_name        TEXT NOT NULL,
    record_id         TEXT NOT NULL,
    record_revision   INTEGER NOT NULL,
    deleted           INTEGER NOT NULL DEFAULT 0,
    data_json         TEXT NOT NULL,
    last_operation_id TEXT,
    updated_at        TEXT NOT NULL,

    PRIMARY KEY (tenant_id, branch_id, table_name, record_id),

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (record_revision >= 1),
    CHECK (deleted IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_canonical_records_table
    ON canonical_records (tenant_id, branch_id, table_name);

CREATE TABLE IF NOT EXISTS operations (
    tenant_id        TEXT NOT NULL,
    operation_id     TEXT NOT NULL,
    branch_id        TEXT NOT NULL,
    client_id        TEXT,
    actor_id         TEXT NOT NULL,
    table_name       TEXT NOT NULL,
    record_id        TEXT NOT NULL,
    base_revision    INTEGER,
    payload_hash     TEXT NOT NULL,
    protocol_version INTEGER NOT NULL,
    status           TEXT NOT NULL,
    result_json      TEXT NOT NULL,
    created_at       TEXT NOT NULL,

    PRIMARY KEY (tenant_id, operation_id),

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT,

    CHECK (length(payload_hash) = 64),
    CHECK (protocol_version >= 1),
    CHECK (base_revision IS NULL OR base_revision >= 0),
    CHECK (status IN ('accepted', 'conflict', 'validation_rejected'))
);

CREATE INDEX IF NOT EXISTS idx_operations_record
    ON operations (tenant_id, branch_id, table_name, record_id);
"#;

/// Applied SQL: the reference structures plus the three additive, NULLable
/// protocol columns on the existing changelog. No backfill, no default value —
/// every pre-existing row reads back exactly as before, with NULL in the new
/// columns.
const UP_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS canonical_records (
    tenant_id         TEXT NOT NULL,
    branch_id         TEXT NOT NULL,
    table_name        TEXT NOT NULL,
    record_id         TEXT NOT NULL,
    record_revision   INTEGER NOT NULL,
    deleted           INTEGER NOT NULL DEFAULT 0,
    data_json         TEXT NOT NULL,
    last_operation_id TEXT,
    updated_at        TEXT NOT NULL,

    PRIMARY KEY (tenant_id, branch_id, table_name, record_id),

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,

    CHECK (record_revision >= 1),
    CHECK (deleted IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_canonical_records_table
    ON canonical_records (tenant_id, branch_id, table_name);

CREATE TABLE IF NOT EXISTS operations (
    tenant_id        TEXT NOT NULL,
    operation_id     TEXT NOT NULL,
    branch_id        TEXT NOT NULL,
    client_id        TEXT,
    actor_id         TEXT NOT NULL,
    table_name       TEXT NOT NULL,
    record_id        TEXT NOT NULL,
    base_revision    INTEGER,
    payload_hash     TEXT NOT NULL,
    protocol_version INTEGER NOT NULL,
    status           TEXT NOT NULL,
    result_json      TEXT NOT NULL,
    created_at       TEXT NOT NULL,

    PRIMARY KEY (tenant_id, operation_id),

    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT,

    CHECK (length(payload_hash) = 64),
    CHECK (protocol_version >= 1),
    CHECK (base_revision IS NULL OR base_revision >= 0),
    CHECK (status IN ('accepted', 'conflict', 'validation_rejected'))
);

CREATE INDEX IF NOT EXISTS idx_operations_record
    ON operations (tenant_id, branch_id, table_name, record_id);

ALTER TABLE sync_changelog ADD COLUMN record_revision INTEGER;
ALTER TABLE sync_changelog ADD COLUMN operation_id TEXT;
ALTER TABLE sync_changelog ADD COLUMN protocol_version INTEGER;
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use lataif_server::migrations::run_migrations;
    use rusqlite::{params, Connection};

    /// Minimal stand-in for the pre-existing embedded schema the migration lands on.
    /// Mirrors `db.rs` (tenants/branches/users/user_branches/sync_changelog).
    fn base_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS tenants (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
                plan TEXT DEFAULT 'starter', active INTEGER DEFAULT 1,
                max_branches INTEGER DEFAULT 3, max_users INTEGER DEFAULT 10,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS branches (
                id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
                name TEXT NOT NULL, country TEXT DEFAULT 'BH', currency TEXT DEFAULT 'BHD',
                address TEXT, active INTEGER DEFAULT 1,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
                email TEXT NOT NULL, password_hash TEXT NOT NULL, name TEXT NOT NULL,
                active INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                UNIQUE(tenant_id, email)
            );
            CREATE TABLE IF NOT EXISTS user_branches (
                user_id TEXT NOT NULL REFERENCES users(id),
                branch_id TEXT NOT NULL REFERENCES branches(id),
                role TEXT NOT NULL DEFAULT 'viewer', is_default INTEGER DEFAULT 0,
                created_at TEXT NOT NULL, PRIMARY KEY (user_id, branch_id)
            );
            CREATE TABLE IF NOT EXISTS sync_changelog (
                id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL,
                branch_id TEXT NOT NULL, table_name TEXT NOT NULL, record_id TEXT NOT NULL,
                action TEXT NOT NULL, data TEXT NOT NULL, user_id TEXT, created_at TEXT NOT NULL
            );
            INSERT INTO tenants (id, name, slug, created_at, updated_at)
                VALUES ('tenant-1', 'T', 't', 'now', 'now');
            INSERT INTO branches (id, tenant_id, name, created_at, updated_at)
                VALUES ('branch-main', 'tenant-1', 'B', 'now', 'now');
            INSERT INTO users (id, tenant_id, email, password_hash, name, created_at, updated_at)
                VALUES ('user-owner', 'tenant-1', 'a@b.c', 'h', 'Admin', 'now', 'now');
            ",
        )
        .unwrap();
        conn
    }

    fn legacy_row(conn: &Connection) {
        conn.execute(
            "INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at)
             VALUES ('tenant-1','branch-main','products','p1','update','{\"brand\":\"X\"}','self-desktop','2026-01-01')",
            [],
        )
        .unwrap();
    }

    fn columns(conn: &Connection, table: &str) -> Vec<String> {
        let mut stmt = conn
            .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .unwrap();
        let v: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        v
    }

    fn table_exists(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
            [name],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
            > 0
    }

    // ── 1. Migration applies on a fresh embedded DB ──────────────────────────
    #[test]
    fn migration_applies_and_creates_the_two_new_tables() {
        let conn = base_db();
        let report = run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        assert_eq!(report.applied, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
        assert!(report.already_current.is_empty());
        // MOBILE-04B2A3 — the canonical runtime-scope binding SSOT (v0014).
        assert!(table_exists(&conn, "mobile_runtime_scope"));
        // MOBILE-04B2A5-R1 — the runtime-scope config audit sink (v0015).
        assert!(table_exists(&conn, "mobile_runtime_scope_audit"));
        assert!(table_exists(&conn, "canonical_records"));
        assert!(table_exists(&conn, "operations"));
        // M6-B3B1 — the new CAS tables (v0010), alongside the untouched v0001 placeholders.
        assert!(table_exists(&conn, "canonical_entities"));
        assert!(table_exists(&conn, "operation_ledger"));
        // M6-B2A
        assert!(table_exists(&conn, "primary_host_config"));
        // M6-B2C4
        assert!(table_exists(&conn, "authority_transfers"));
        assert!(table_exists(&conn, "root_custody"));
        // M6-B3A
        assert!(table_exists(&conn, "sync_change_quarantine"));
    }

    // ── M6-B2C4 §3 — an existing DB picks up exactly what it is missing ──────
    //
    // The interesting property is not "a fresh DB gets everything" (test 1) but "a DB that
    // stopped at some earlier version gets the rest, and only the rest". A migration that
    // re-ran an already-applied version would be how a live shop loses data.
    #[test]
    fn a_partially_migrated_db_applies_only_the_missing_versions() {
        for stop_at in [3usize, 5usize, 7usize] {
            let conn = base_db();
            let partial = &EMBEDDED_MIGRATIONS[..stop_at];
            let first = run_migrations(&conn, partial).unwrap();
            assert_eq!(first.applied, (1..=stop_at as i64).collect::<Vec<_>>());

            let rest = run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
            assert_eq!(
                rest.applied,
                ((stop_at as i64 + 1)..=22).collect::<Vec<_>>(),
                "a DB at v000{stop_at} must apply exactly the missing versions"
            );
            assert_eq!(rest.already_current, (1..=stop_at as i64).collect::<Vec<_>>());
            assert!(table_exists(&conn, "authority_transfers"));
            assert!(table_exists(&conn, "root_custody"));
        }
    }

    // ── M6-B2C4 §3 — every version number is claimed exactly once ────────────
    #[test]
    fn migration_versions_are_unique_and_ascending() {
        let versions: Vec<i64> = EMBEDDED_MIGRATIONS.iter().map(|m| m.version).collect();
        assert_eq!(versions, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
        let mut sorted = versions.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted, versions, "strictly ascending, no duplicates");
        // A duplicate version is the failure mode of merging two branches that each added
        // "the next" migration — it silently skips one of them.
        let names: std::collections::HashSet<&str> =
            EMBEDDED_MIGRATIONS.iter().map(|m| m.name).collect();
        assert_eq!(names.len(), EMBEDDED_MIGRATIONS.len(), "no duplicate names either");
    }

    // ── M6-B2C4 §3 — v0006 declares its structure exactly as it applies it ───
    #[test]
    fn v0006_reference_sql_equals_up_sql() {
        // v0006 only CREATEs, so the drift reference can execute it verbatim in an empty
        // in-memory DB. (v0001 cannot — see the module docs on `up_sql != reference_sql`.)
        assert_eq!(
            V0006_AUTHORITY_TRANSFER_AND_ROOT_CUSTODY.up_sql,
            V0006_AUTHORITY_TRANSFER_AND_ROOT_CUSTODY.reference_sql
        );
        assert!(!V0006_SQL.to_uppercase().contains("ALTER TABLE"));
        assert!(!V0006_SQL.to_uppercase().contains("DROP "));
        // A migration never seeds business data.
        assert!(!V0006_SQL.to_uppercase().contains("INSERT INTO"));
    }

    // ── M6-B2C4 §3 — the DB itself carries the state invariants ──────────────
    #[test]
    fn v0006_check_constraints_reject_invalid_states() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        // `base_db` already seeds tenant-1 / branch-main; the FKs below need them to exist.

        let insert = |state: &str, level: &str| {
            conn.execute(
                "INSERT INTO authority_transfers
                   (transfer_id, tenant_id, branch_id, source_authority_id, target_authority_id,
                    source_install_id, target_install_id, root_key_id, root_generation,
                    target_certificate, target_certificate_hash, commit_secret_hash,
                    abort_secret_hash, state, confirmation_level, created_at, confirmed_at,
                    committed_at, activated_at, aborted_at)
                 VALUES (?1,'tenant-1','branch-main','a','b','src','tgt','rk',1,'{}','h','ch','ah',
                         ?2, ?3, 'n','n','n','n','n')",
                params![uuid::Uuid::new_v4().to_string(), state, level],
            )
        };
        // The honest level is the ONLY one the schema accepts. A column that could hold
        // "device_attested" would be a lie one UPDATE away.
        assert!(insert("committed", "locally_confirmed_not_device_attested").is_ok());
        assert!(insert("committed", "device_attested").is_err(), "no invented attestation level");
        assert!(insert("committed", "verified").is_err());
        // Unknown states are refused outright.
        assert!(insert("something_else", "locally_confirmed_not_device_attested").is_err());

        // source == target would retire the only custody and hand it back to the same box.
        assert!(
            conn.execute(
                "INSERT INTO authority_transfers
                   (transfer_id, tenant_id, branch_id, source_authority_id, target_authority_id,
                    source_install_id, target_install_id, root_key_id, root_generation,
                    target_certificate, target_certificate_hash, commit_secret_hash,
                    abort_secret_hash, state, created_at)
                 VALUES ('t-self','tenant-1','branch-main','a','b','same','same','rk',1,'{}','h',
                         'ch','ah','issued_pending','n')",
                [],
            )
            .is_err(),
            "a transfer to oneself must be impossible at the schema level"
        );

        // root_custody: unknown state
        assert!(
            conn.execute(
                "INSERT INTO root_custody
                   (tenant_id, root_key_id, root_generation, install_id, state, created_at)
                 VALUES ('tenant-1','rk',1,'i','nonsense','n')",
                [],
            )
            .is_err()
        );
        // …and a pending target custody without the transfer that created it
        assert!(
            conn.execute(
                "INSERT INTO root_custody
                   (tenant_id, root_key_id, root_generation, install_id, transfer_id, state,
                    created_at)
                 VALUES ('tenant-1','rk',1,'i',NULL,'target_pending','n')",
                [],
            )
            .is_err(),
            "target_pending exists only because a transfer created it"
        );
    }

    // ── M6-B3B1 §3 — v0010 declares its structure exactly as it applies it ───
    #[test]
    fn v0010_reference_equals_up_and_only_creates() {
        assert_eq!(
            V0010_CANONICAL_REVISION_CAS.up_sql,
            V0010_CANONICAL_REVISION_CAS.reference_sql
        );
        let up = V0010_SQL.to_uppercase();
        assert!(!up.contains("ALTER TABLE"), "v0010 must not touch v0001's frozen tables");
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    // ── M6-B3B1 §3 — the CAS tables carry their state invariants in the DB ────
    #[test]
    fn v0010_check_constraints_reject_invalid_cas_states() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        let h64 = "a".repeat(64);

        // canonical_entities: revision >= 1, is_tombstone in (0,1), hash length 64.
        let entity = |rid: &str, rev: i64, tomb: i64, hash: &str| {
            conn.execute(
                "INSERT INTO canonical_entities
                   (tenant_id, branch_id, table_name, record_id, current_revision, canonical_data,
                    is_tombstone, last_operation_id, canonical_hash, created_at, updated_at)
                 VALUES ('tenant-1','branch-main','products',?1,?2,'{}',?3,'op',?4,'n','n')",
                params![rid, rev, tomb, hash],
            )
        };
        assert!(entity("e1", 1, 0, &h64).is_ok());
        assert!(entity("e2", 0, 0, &h64).is_err(), "revision must be >= 1");
        assert!(entity("e3", 1, 2, &h64).is_err(), "is_tombstone must be 0/1");
        assert!(entity("e4", 1, 0, "short").is_err(), "canonical_hash must be 64 chars");

        // operation_ledger: typed principal (no users FK), action/status/base/hash contracts, GLOBAL
        // op_id uniqueness. `ptype`/`pid` are free — a device/system principal has no users row.
        let op = |oid: &str, ptype: &str, pid: &str, action: &str, base: i64, hash: &str, status: &str| {
            conn.execute(
                "INSERT INTO operation_ledger
                   (operation_id, tenant_id, branch_id, principal_type, principal_id, table_name,
                    record_id, action, base_revision, request_hash, result_status, applied_revision,
                    result_json, created_at, completed_at)
                 VALUES (?1,'tenant-1','branch-main',?2,?3,'products','r',?4,?5,?6,?7,1,'{}','n','n')",
                params![oid, ptype, pid, action, base, hash, status],
            )
        };
        // M6-B3B1A — device and system principals persist WITHOUT any users row (there is no users FK).
        assert!(op("o1", "user", "user-owner", "insert", 0, &h64, "applied").is_ok());
        assert!(op("o1d", "device", "dev-ed25519-abc", "insert", 0, &h64, "applied").is_ok(), "device needs no users row");
        assert!(op("o1s", "system", "self-desktop", "insert", 0, &h64, "applied").is_ok(), "system needs no users row");
        assert!(op("o6", "robot", "x", "insert", 0, &h64, "applied").is_err(), "principal_type enum");
        assert!(op("o7", "user", "", "insert", 0, &h64, "applied").is_err(), "principal_id must be non-empty");
        assert!(op("o2", "user", "u", "frobnicate", 0, &h64, "applied").is_err(), "action enum");
        assert!(op("o3", "user", "u", "update", -1, &h64, "applied").is_err(), "base_revision >= 0");
        assert!(op("o4", "user", "u", "update", 1, "short", "applied").is_err(), "request_hash 64 chars");
        assert!(op("o5", "user", "u", "update", 1, &h64, "maybe").is_err(), "result_status enum");
        // The v0001 `operations` table keyed (tenant_id, operation_id); v0010 makes operation_id
        // globally unique, matching the directive's `Eindeutigkeit: operation_id`.
        assert!(op("o1", "user", "u", "update", 1, &h64, "applied").is_err(), "operation_id is globally unique");
    }

    // ── MOBILE-04B2A3 — v0014 declares its structure exactly as it applies it ─
    #[test]
    fn v0014_reference_equals_up_and_only_creates() {
        assert_eq!(
            V0014_MOBILE_RUNTIME_SCOPE.up_sql,
            V0014_MOBILE_RUNTIME_SCOPE.reference_sql
        );
        let up = V0014_SQL.to_uppercase();
        assert!(!up.contains("ALTER TABLE"), "v0014 must not touch frozen tables");
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    // ── MOBILE-04B2A3 — the binding table carries its invariants in the DB ────
    #[test]
    fn v0014_check_constraints_and_single_active_binding() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        let ins = |instance: &str, rev: i64, status: &str| {
            conn.execute(
                "INSERT INTO mobile_runtime_scope
                   (server_instance_id, binding_revision, tenant_id, branch_id, configured_by, configured_at, status)
                 VALUES (?1, ?2, 'tenant-1', 'branch-main', 'user-owner', 'now', ?3)",
                params![instance, rev, status],
            )
        };
        assert!(ins("inst-1", 1, "active").is_ok());
        assert!(ins("inst-1", 0, "active").is_err(), "binding_revision must be >= 1");
        assert!(ins("inst-1", 2, "frozen").is_err(), "status enum");
        // exactly one ACTIVE binding per install (partial unique index); a superseded one is fine.
        assert!(ins("inst-1", 2, "active").is_err(), "two active bindings for one install are refused");
        assert!(ins("inst-1", 2, "superseded").is_ok(), "history rows (superseded) coexist");
    }

    // ── MOBILE-04B2A5-R1 — v0015 declares its structure exactly as it applies it ─
    #[test]
    fn v0015_reference_equals_up_and_only_creates() {
        assert_eq!(V0015_MOBILE_RUNTIME_SCOPE_AUDIT.up_sql, V0015_MOBILE_RUNTIME_SCOPE_AUDIT.reference_sql);
        let up = V0015_SQL.to_uppercase();
        assert!(!up.contains("ALTER TABLE"));
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    // ── BACKUP-LOCATION — v0016 declares its structure exactly as it applies it ─
    #[test]
    fn v0016_reference_equals_up_and_only_creates() {
        assert_eq!(V0016_BACKUP_LOCATION_CONFIG.up_sql, V0016_BACKUP_LOCATION_CONFIG.reference_sql);
        let up = V0016_SQL.to_uppercase();
        assert!(up.contains("CREATE TABLE IF NOT EXISTS BACKUP_LOCATION_CONFIG"));
        assert!(!up.contains("ALTER TABLE"));
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    // ── BACKUP-RETENTION — v0017 declares its structure exactly as it applies it ─
    #[test]
    fn v0017_reference_equals_up_and_only_creates() {
        assert_eq!(V0017_BACKUP_RETENTION_CONFIG.up_sql, V0017_BACKUP_RETENTION_CONFIG.reference_sql);
        let up = V0017_SQL.to_uppercase();
        assert!(up.contains("CREATE TABLE IF NOT EXISTS BACKUP_RETENTION_CONFIG"));
        assert!(!up.contains("ALTER TABLE"));
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    // ── MEDIA-ROOT-GC — v0018 declares its structure exactly as it applies it ─
    #[test]
    fn v0018_reference_equals_up_and_only_creates() {
        assert_eq!(V0018_MEDIA_GC_RUNS.up_sql, V0018_MEDIA_GC_RUNS.reference_sql);
        let up = V0018_SQL.to_uppercase();
        assert!(up.contains("CREATE TABLE IF NOT EXISTS MEDIA_GC_RUNS"));
        assert!(!up.contains("ALTER TABLE"));
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    // ── MOBILE-I1 — v0019 declares its structure exactly as it applies it ────
    #[test]
    fn v0020_reference_equals_up_and_only_creates() {
        // MOBILE-QUEUE — die Wartezeiten liegen in einer EIGENEN Tabelle; die Inbox bleibt unberuehrt.
        assert_eq!(V0020_MOBILE_UPLOAD_RETRY.up_sql, V0020_MOBILE_UPLOAD_RETRY.reference_sql);
        let up = V0020_SQL.to_uppercase();
        assert!(up.contains("CREATE TABLE IF NOT EXISTS MOBILE_UPLOAD_RETRY"));
        assert!(!up.contains("ALTER TABLE"), "v0020 must not touch the frozen inbox table");
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    #[test]
    fn v0019_reference_equals_up_and_only_creates() {
        assert_eq!(V0019_STOCK_CHECKS.up_sql, V0019_STOCK_CHECKS.reference_sql);
        let up = V0019_SQL.to_uppercase();
        assert!(up.contains("CREATE TABLE IF NOT EXISTS STOCK_CHECKS"));
        assert!(!up.contains("ALTER TABLE"));
        assert!(!up.contains("DROP "));
        assert!(!up.contains("INSERT INTO"), "a migration never seeds data");
    }

    /// The stock-check contract is only worth anything if the database itself refuses the states
    /// the UI must never produce. Asserted here rather than in the handler, because a handler can
    /// be bypassed by a second caller and the table cannot.
    #[test]
    fn v0019_rejects_unknown_status_source_and_oversized_notes() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        let insert = |status: &str, source: &str, notes: Option<String>| {
            conn.execute(
                "INSERT INTO stock_checks
                   (check_id, tenant_id, branch_id, product_id, status, notes,
                    checked_at, checked_by, checked_by_name, source, request_id, created_at)
                 VALUES ('c-1','t','b','p',?1,?2,'2026-01-01T00:00:00Z',NULL,NULL,?3,NULL,'2026-01-01T00:00:00Z')",
                rusqlite::params![status, notes, source],
            )
        };
        assert!(insert("gone", "mobile", None).is_err(), "unknown status must be refused");
        assert!(insert("available", "watch", None).is_err(), "unknown source must be refused");
        assert!(
            insert("available", "mobile", Some("x".repeat(501))).is_err(),
            "notes beyond the 500-character limit must be refused"
        );
        assert!(insert("available", "mobile", Some("In safe".into())).is_ok());
    }

    /// A retry of the SAME request must not become a second observation, while a deliberate new
    /// check always can — including a second un-keyed one, since NULL never collides in UNIQUE.
    #[test]
    fn v0019_request_id_is_idempotent_but_null_is_always_a_new_event() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        let insert = |id: &str, req: Option<&str>| {
            conn.execute(
                "INSERT INTO stock_checks
                   (check_id, tenant_id, branch_id, product_id, status, notes,
                    checked_at, checked_by, checked_by_name, source, request_id, created_at)
                 VALUES (?1,'t','b','p','available',NULL,'2026-01-01T00:00:00Z',NULL,NULL,'mobile',?2,'2026-01-01T00:00:00Z')",
                rusqlite::params![id, req],
            )
        };
        assert!(insert("c-1", Some("r-1")).is_ok());
        assert!(insert("c-2", Some("r-1")).is_err(), "same request_id must not create a second row");
        assert!(insert("c-3", Some("r-2")).is_ok(), "a new request is a new check");
        assert!(insert("c-4", None).is_ok());
        assert!(insert("c-5", None).is_ok(), "un-keyed checks never collide");
    }

    // ── 2. Idempotent: second run is a verified no-op ────────────────────────
    #[test]
    fn migration_is_idempotent() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        let second = run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        assert!(second.applied.is_empty(), "second run must apply nothing");
        assert_eq!(second.already_current, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
        // and a third, to be sure the ALTERs are not retried
        let third = run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        assert!(third.applied.is_empty());
    }

    // ── 3. The five pre-existing tables survive untouched ────────────────────
    #[test]
    fn existing_five_tables_remain() {
        let conn = base_db();
        let before: Vec<Vec<String>> = ["tenants", "branches", "users", "user_branches"]
            .iter()
            .map(|t| columns(&conn, t))
            .collect();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        for t in ["tenants", "branches", "users", "user_branches", "sync_changelog"] {
            assert!(table_exists(&conn, t), "{t} must still exist");
        }
        let after: Vec<Vec<String>> = ["tenants", "branches", "users", "user_branches"]
            .iter()
            .map(|t| columns(&conn, t))
            .collect();
        assert_eq!(before, after, "untouched tables must keep their exact columns");
    }

    // ── 4. Existing changelog rows unchanged; new columns NULL ───────────────
    #[test]
    fn legacy_changelog_rows_are_unchanged_and_new_columns_are_null() {
        let conn = base_db();
        legacy_row(&conn);
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();

        let (table, record, action, data, user, created): (String, String, String, String, String, String) = conn
            .query_row(
                "SELECT table_name, record_id, action, data, user_id, created_at FROM sync_changelog WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!(table, "products");
        assert_eq!(record, "p1");
        assert_eq!(action, "update");
        assert_eq!(data, "{\"brand\":\"X\"}");
        assert_eq!(user, "self-desktop");
        assert_eq!(created, "2026-01-01");

        let (rev, op, pv): (Option<i64>, Option<String>, Option<i64>) = conn
            .query_row(
                "SELECT record_revision, operation_id, protocol_version FROM sync_changelog WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(rev.is_none(), "no invented revision backfill");
        assert!(op.is_none());
        assert!(pv.is_none());
    }

    // ── 5. The three additive columns exist, appended at the end ─────────────
    #[test]
    fn changelog_gains_exactly_three_nullable_columns() {
        let conn = base_db();
        let before = columns(&conn, "sync_changelog");
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        let after = columns(&conn, "sync_changelog");
        // B2-G2 (v0022) — vier weitere additive, nullbare Spalten für Vorgangsgruppen (§11.6: mit Prüfsumme), hinten angefügt.
        assert_eq!(after.len(), before.len() + 7);
        assert_eq!(&after[..before.len()], &before[..], "existing columns keep position");
        assert_eq!(&after[before.len()..], &["record_revision", "operation_id", "protocol_version", "group_id", "group_seq", "group_size", "group_checksum"]);
    }

    // ── 6. Nothing is auto-populated ─────────────────────────────────────────
    #[test]
    fn no_rows_are_created_in_the_new_tables() {
        let conn = base_db();
        legacy_row(&conn);
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        for t in ["canonical_records", "operations"] {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{t} must stay empty in M6-B1");
        }
    }

    // ── 7. The drift reference must describe exactly the new tables ──────────
    #[test]
    fn reference_sql_is_the_new_table_prefix_of_up_sql() {
        assert!(
            UP_SQL.starts_with(REFERENCE_SQL.trim_end()),
            "REFERENCE_SQL must be the verbatim leading part of UP_SQL — otherwise \
             drift detection would verify a structure that was never applied"
        );
        assert!(!REFERENCE_SQL.contains("ALTER TABLE"));
        assert_eq!(UP_SQL.matches("ALTER TABLE sync_changelog ADD COLUMN").count(), 3);
    }

    // ── 8. Drift detection actually guards the new tables ────────────────────
    #[test]
    fn tampering_with_a_new_table_is_detected_as_drift() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        conn.execute_batch("ALTER TABLE canonical_records ADD COLUMN sneaky TEXT;")
            .unwrap();
        let err = run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap_err();
        assert!(
            format!("{err:?}").contains("SchemaDrift"),
            "post-hoc tampering must surface as drift, got: {err:?}"
        );
    }

    // ── 9. authority_epoch is deliberately absent (no false guarantee) ───────
    #[test]
    fn operations_has_no_authority_epoch_yet() {
        let conn = base_db();
        run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
        let cols = columns(&conn, "operations");
        assert!(
            !cols.iter().any(|c| c == "authority_epoch"),
            "M6-A4: the authority contract is not enforceable yet — the schema must \
             not imply it. M6-B2 adds the column with the mechanism."
        );
        for expected in [
            "tenant_id", "operation_id", "client_id", "actor_id", "table_name",
            "record_id", "base_revision", "payload_hash", "protocol_version",
            "status", "result_json", "created_at",
        ] {
            assert!(cols.iter().any(|c| c == expected), "operations must carry {expected}");
        }
    }
}
