// ═══════════════════════════════════════════════════════════
// LATAIF — Database Layer
// Multi-Branch, Offline-First, Sync-Ready
// ═══════════════════════════════════════════════════════════

import initSqlJs, { type Database } from 'sql.js';
import { classifyLegacyInvoiceLines } from '@/core/lots/stock-contract';
import { backfillInvoiceNumberFinalized } from '@/core/invoices/final-number';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { v4 as uuid } from 'uuid';
import { DEFAULT_CATEGORIES } from '../models/default-categories';
import { migrateCategoryStonesV1 } from './category-stones-migration';
import { sweepDeletedProductLeftovers, type LeftoverDb } from '../products/product-leftovers';
import SCHEMA from './schema.sql?raw';
// MEDIA-03A — additive, INACTIVE core media schema (content-addressed store).
// Applied idempotently at the end of runMigrations(); creates empty tables +
// invariant triggers only. No writer, no FS files, no sync activation.
import { applyMediaSchema } from './media-schema';
import { isTransactionActive, markSavePending } from './transaction-context';
import { B1_MIGRATION_SQL } from '../operations/migration';
import { syncMirrorTriggers } from '../sync/primary-mirror';
import { SKU_SEQUENCES_DDL } from '../products/sku-sequence';
import { A1_UPGRADE_SQL } from './a1-upgrade';
import { COMMAND_LEDGER_DDL, COMMAND_LEDGER_INDEX } from '@/core/bridge/command-ledger';
import { setDurableSaver, markDurabilityDegraded, noteDurableWrite } from '@/core/bridge/durability-state';
import { installWriteGuard, isDataMutation } from './write-guard';
import { isFilialansicht, nurLesenSperre, NUR_LESEN_FEHLER } from '@/core/filialansicht/modus';
import { schemaVon, pruefeSchema, kompatFehler } from '@/core/filialansicht/schema-kompat';
import { assertTransactionHealthy, isTransactionUnhealthy } from './transaction-health';
import {
  INVENTORY_SESSION_DDL, INVENTORY_SESSION_ITEMS_DDL, INVENTORY_SESSION_REVISION_UPGRADE,
  INVENTORY_BOOTSTRAP_DDL, INVENTORY_BOOTSTRAP_SEED,
} from '../stock/inventory-session';
import { getRuntimePaths } from '../runtime/runtime-paths';
import { hasStockLotsTable, runLegacyStockRepairsOnce } from './legacy-stock-repair';
import { goldCategoryAllowedNew, runGoldConditionMigrationOnce } from './legacy-gold-condition';
import { widenStockAdjustmentDirections } from './stock-adjustment-schema';
import {
  atomicWrite,
  createSaveCoalescer,
  StaleWriteError,
  type DiskSig,
  type FsLike,
} from './atomic-persist';

let db: Database | null = null;
const STORAGE_KEY = 'lataif_db_v2';

// D2: Signatur (size+mtime), wie wir den Disk-Stand der lataif.db zuletzt geladen/geschrieben
// haben. null = keine Baseline (frischer Start / nach Reset). Schützt vor Stale-Overwrite:
// weicht die Datei vor einem Save von dieser Signatur ab, wurde sie fremd verändert → Save wird
// verweigert statt einen neueren Stand blind zu überschreiben. Wird bei Load und nach jedem
// erfolgreichen atomaren Write aktualisiert.
let lastKnownDiskSig: DiskSig | null = null;
// Eindeutiger Temp-Namensteil pro App-Session (uuid ist bereits importiert; kein Date.now nötig).
const TMP_SESSION_TAG = uuid().slice(0, 8);
let tmpSeq = 0;
let lastTmpPath: string | null = null;

// ── Tauri detection ──
function isTauri(): boolean {
  return !!(window as any).__TAURI_INTERNALS__;
}

async function getTauriFs() {
  return await import('@tauri-apps/plugin-fs');
}

// D2: Tauri plugin-fs auf die minimale FsLike-Schnittstelle des atomic-persist-Kerns abbilden.
// Expliziter Adapter statt Cast — robust gegen abweichende optionale Parameter der Plugin-API.
async function getFsLike(): Promise<FsLike> {
  const fs = await getTauriFs();
  return {
    writeFile: (p, d) => fs.writeFile(p, d),
    stat: async (p) => {
      const s = await fs.stat(p);
      return { size: s.size, mtime: s.mtime };
    },
    rename: (a, b) => fs.rename(a, b),
    remove: (p) => fs.remove(p),
    mkdir: (p, o) => fs.mkdir(p, o),
  };
}

// DATA-ROOT-I1 — both come from the native resolver, which decided ONCE at startup where the data
// root is. This file used to compute `appDataDir() + 'lataif.db'` itself, and the filename lived
// here as a local constant; that was correct only while the root was AppData by definition. The
// name now lives in exactly one place, `data_root::BUSINESS_DB_FILENAME`.
async function getAppDataDir(): Promise<string> {
  return (await getRuntimePaths()).dataRoot;
}

async function getDbFilePath(): Promise<string> {
  return (await getRuntimePaths()).businessDb;
}

// ── Load DB from file (Tauri) or localStorage (browser) ──
/**
 * CENTRAL-C6-P1 — "es gibt keine Datenbank" und "ich komme an die Datenbank nicht heran" sind
 * zwei verschiedene Antworten, und sie waren hier jahrelang dieselbe: jeder Lesefehler wurde zu
 * `null`, und `null` heisst weiter unten "Erstlauf, leg eine neue an". Eine vorhandene, nur
 * gerade nicht lesbare Datei wurde damit zum Erstlauf — und der naechste Speichervorgang legte
 * die leere Datenbank an ihre Stelle. Deshalb sagt diese Funktion jetzt, WELCHER der drei
 * Zustaende vorliegt, und der Aufrufer entscheidet.
 */
export type LoadedDb =
  | { kind: 'missing' }
  | { kind: 'bytes'; data: Uint8Array }
  | { kind: 'unreadable'; reason: string };

/**
 * CENTRAL-C6-P1 — der Zustand, in dem NICHTS passieren darf: es gibt eine Geschaeftsdatenbank,
 * aber sie laesst sich nicht oeffnen. Kein neuer Bestand, kein Speichern, keine Bereitschaft.
 * Die Oberflaeche erkennt diesen Fehler an seinem Namen und zeigt den Weg zur Wiederherstellung.
 */
export class DatabaseRecoveryRequiredError extends Error {
  readonly code = 'DB_RECOVERY_REQUIRED';
  readonly reason: string;
  constructor(reason: string) {
    super(`DB_RECOVERY_REQUIRED: ${reason}`);
    this.name = 'DatabaseRecoveryRequiredError';
    this.reason = reason;
  }
}

async function loadSavedDb(): Promise<LoadedDb> {
  if (isTauri()) {
    let fs: Awaited<ReturnType<typeof getTauriFs>>;
    let path: string;
    try {
      fs = await getTauriFs();
      path = await getDbFilePath();
    } catch (err) {
      // Wir konnten nicht einmal FRAGEN, ob es die Datei gibt. Abwesenheit ist damit nicht
      // bewiesen — und ohne diesen Beweis wird nichts Neues angelegt.
      return { kind: 'unreadable', reason: `existence check failed: ${String(err)}` };
    }
    // POST-PARITY R7C R4 — fehlt / Bytes / unlesbar entscheidet `loadDbFile`: eine vorhandene
    // 0-Byte-Datei ist unlesbar (nie „leer anfangen"), und „fehlt" gilt erst, wenn die Nachfrage
    // ausdrücklich „nicht gefunden" meldet — ein Lesefehler ist kein Beweis für eine fehlende Datei.
    const { loadDbFile } = await import('./db-file-load');
    const r = await loadDbFile({
      exists: (p) => fs.exists(p),
      readFile: (p) => fs.readFile(p),
      stat: async (p) => { const s = await fs.stat(p); return { size: s.size, mtime: s.mtime }; },
    }, path);
    if (r.kind === 'missing') {
      lastKnownDiskSig = null; // keine Datei → keine Baseline
      return { kind: 'missing' };
    }
    if (r.kind === 'unreadable') {
      console.warn('[DB] Tauri file load refused:', r.reason);
      return r;
    }
    // D2: Baseline-Signatur der GERADE geladenen Datei — der Stale-Guard vergleicht spätere Saves
    // gegen genau diesen Stand (nicht stat-bar → keine Baseline, fail-open wie bisher).
    lastKnownDiskSig = r.sig;
    return { kind: 'bytes', data: r.data };
  }

  // Browser fallback
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) {
    try {
      return { kind: 'bytes', data: Uint8Array.from(atob(saved), c => c.charCodeAt(0)) };
    } catch { /* corrupt */ }
  }
  return { kind: 'missing' };
}

// ── Save DB to file (Tauri) or localStorage (browser) ──
async function persistDb(data: Uint8Array): Promise<void> {
  // MULTI-BRANCH Stufe 4 — im Nur-Lesen-Modus gibt es keinen Speicherweg (auch Rust hat dort keinen).
  if (isFilialansicht()) throw new Error(NUR_LESEN_FEHLER);
  if (isTauri()) {
    const fs = await getFsLike();
    const dir = await getAppDataDir();
    const finalPath = await getDbFilePath();
    // Best-effort: eine evtl. übriggebliebene Temp-Datei eines vorigen Versuchs entfernen.
    if (lastTmpPath) await fs.remove(lastTmpPath).catch(() => {});
    // Eindeutiger Temp-Pfad im selben Verzeichnis (gleiches Volume → rename ist atomar).
    const tmpPath = `${finalPath}.tmp-${TMP_SESSION_TAG}-${tmpSeq++}`;
    lastTmpPath = tmpPath;
    // Atomarer Write (Temp → verify → rename) + Stale-Guard. Wirft bei Konflikt/Fehler,
    // OHNE die finale Datei zu beschädigen. Rückgabe = neue Baseline-Signatur.
    lastKnownDiskSig = await atomicWrite(fs, { dir, finalPath, tmpPath, data, baseline: lastKnownDiskSig });
    lastTmpPath = null; // rename hat den Temp konsumiert
    // MULTI-BRANCH Stufe 2 — nach erfolgreichem Speichern nur ein Hinweis an Rust (vormerken, nichts warten).
    void import('@tauri-apps/api/core').then((c) => c.invoke('filialabzug_hinweis')).catch(() => { /* nie blockierend */ });
    return;
  }

  // Browser-only fallback (localStorage.setItem ist synchron/atomar genug).
  localStorage.setItem(STORAGE_KEY, encodeForLocalStorage(data));
}

function encodeForLocalStorage(data: Uint8Array): string {
  const CHUNK = 8192;
  let binary = '';
  for (let i = 0; i < data.length; i += CHUNK) {
    binary += String.fromCharCode(...data.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// Synchroner Browser-Save fuer beforeunload — async-Pfade laufen waehrend
// Window-Close nicht zuverlaessig durch, localStorage.setItem dagegen blockiert
// die Main-Thread und ist garantiert persistiert bevor der Tab zumacht.
function persistDbSync(data: Uint8Array): void {
  if (isTauri()) return; // Tauri kann hier nichts synchron tun
  try {
    localStorage.setItem(STORAGE_KEY, encodeForLocalStorage(data));
  } catch (err) {
    console.error('[DB] sync persist failed:', err);
  }
}

// ── Generische String-'null'-Heilung ──────────────────────────
// Sync-Bug (applyUpsert bis v0.8.0): JSON-null wurde beim Apply als TEXT 'null'
// geschrieben (typeof null === 'object' → JSON.stringify(null)) — über Jahre in
// beliebige Spalten gesynct (products-Preise, order_lines.product_id,
// ledger_entries.reverses_entry_id, …). Der Text 'null' ist truthy und bricht
// jede IS-NULL-Logik — v.a. die Ledger-Guards: hasLedgerEntries sah keine
// Originale (Backfill duplizierte bei jedem Klick), reverseSource fand nichts
// (Stornos als No-op). 'null' als echter Nutzwert ist in keiner Fachspalte
// legitim → flächig auf SQL-NULL. Ausgenommen changelog/audit_log (JSON-
// Payload-Tabellen — 'null' kann dort gültiges JSON sein, keine Logik liest
// sie mit IS NULL). Nur nullbare Nicht-PK-Spalten (NOT NULL würde werfen).
// Läuft bei jedem Start (idempotent, in-memory schnell) — fängt auch Strings,
// die Alt-Clients während der Update-Übergangsphase erneut reinsyncen.
// Root-Cause-Fix: sync-service.applyUpsert bindet null jetzt als SQL-NULL.
function healSyncStringNulls(database: Database): void {
  try {
    const tablesRes = database.exec(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          AND name NOT IN ('changelog', 'audit_log')`
    );
    if (tablesRes.length === 0) return;
    let healed = 0;
    for (const row of tablesRes[0].values) {
      const table = String(row[0]);
      let cols;
      try { cols = database.exec(`PRAGMA table_info("${table}")`); } catch { continue; }
      if (cols.length === 0) continue;
      // PRAGMA table_info-Spalten: cid, name, type, notnull, dflt_value, pk
      for (const c of cols[0].values) {
        const name = String(c[1]);
        if (Number(c[3]) || Number(c[5])) continue; // notnull oder pk
        try {
          database.run(`UPDATE "${table}" SET "${name}" = NULL WHERE "${name}" = 'null'`);
          const ch = database.exec('SELECT changes() AS n');
          healed += Number(ch[0]?.values?.[0]?.[0] || 0);
        } catch { /* Spalte defensiv überspringen */ }
      }
    }
    if (healed > 0) console.log(`[DB] String-'null'-Heilung: ${healed} Werte → SQL-NULL`);
  } catch (err) {
    console.warn('[DB] healSyncStringNulls failed:', err);
  }
}

/**
 * SSOT-DUPLICATION FIX (2026-08-10) — one derivation of a category's attribute spec.
 *
 * Five start-up statements used to carry a FROZEN JSON COPY of these attribute lists and force them
 * onto `categories.attributes` on every launch. That silently reverted the source of truth: making
 * `case_diameter_mm` optional in `default-categories.ts` changed the model, the mobile schema and the
 * validators — and then the app overwrote the stored category with the old copy on the next start, so
 * the create dialog still demanded it.
 *
 * ## Why deriving from the SSOT is correct here, and not a rewrite of history
 *
 * These are NOT one-time historical migrations. `runMigrations` has no version table and no applied
 * bookkeeping: the whole array is re-executed on EVERY boot of EVERY existing install (see the
 * `if (saved)` path in `initDatabase`, which runs SCHEMA + runMigrations and never seeds). Each
 * statement is an unconditional, idempotent reconciliation of the CURRENT category definition, and
 * every release simply shipped its own literal — so an upgraded install has only ever seen the newest
 * one. Reading the SSOT therefore changes no historical semantics; it removes a second copy that had
 * to be edited by hand and, when it was not, silently won.
 *
 * `seedCleanDatabase` performs the same SSOT-derived reconciliation, but only on a FRESH install —
 * which is exactly why the stale literals were invisible until an existing database was upgraded.
 */
export function categoryAttributesSql(categoryId: string): string {
  const cat = DEFAULT_CATEGORIES.find((c) => c.id === categoryId);
  if (!cat) throw new Error(`[DB] unknown category in a migration: ${categoryId}`);
  // SQLite string literal: the only character needing an escape is the single quote.
  const json = JSON.stringify(cat.attributes).replace(/'/g, "''");
  return `UPDATE categories SET attributes = '${json}' WHERE id = '${categoryId}'`;
}

function runMigrations(database: Database): void {
  // STARTUP-MIGRATION-INTEGRITY — VOR dem Block festhalten, ob die Datenbank die Lose schon kannte: dann liefen die
  // historischen Bestandskorrekturen dort bereits (s. legacy-stock-repair.ts). `SCHEMA` legt `stock_lots` nicht an.
  const hadStockLots = hasStockLotsTable(database);
  // F10 — ebenso VOR dem Block: erlaubte Gold-Schmuck „New" schon (dann lief die historische Umstellung längst)?
  const goldAllowedNew = goldCategoryAllowedNew(database);
  // Each migration wrapped: ignore "duplicate column" errors on re-run.
  const migrations: string[] = [
    `ALTER TABLE consignments ADD COLUMN commission_type TEXT DEFAULT 'percent'`,
    `ALTER TABLE consignments ADD COLUMN commission_value REAL`,
    `CREATE TABLE IF NOT EXISTS order_payments (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      paid_at TEXT NOT NULL,
      method TEXT,
      reference TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    )`,
    `ALTER TABLE invoices ADD COLUMN tip_amount REAL DEFAULT 0`,
    `ALTER TABLE invoices ADD COLUMN butterfly INTEGER DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS tax_payments (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      year INTEGER NOT NULL,
      quarter INTEGER NOT NULL,
      amount REAL NOT NULL,
      source TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      reference TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `INSERT OR IGNORE INTO settings (branch_id, key, value, category, updated_at)
     SELECT 'branch-main', 'finance.card_fee_rate', '2.2', 'finance', datetime('now')
     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE branch_id = 'branch-main' AND key = 'finance.card_fee_rate')`,
    // v0.7.26 — zweite Karten-Rate fuer Amex (American Express), default 2.5%.
    `INSERT OR IGNORE INTO settings (branch_id, key, value, category, updated_at)
     SELECT 'branch-main', 'finance.card_fee_rate_amex', '2.5', 'finance', datetime('now')
     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE branch_id = 'branch-main' AND key = 'finance.card_fee_rate_amex')`,
    `INSERT OR IGNORE INTO settings (branch_id, key, value, category, updated_at)
     SELECT 'branch-main', 'finance.fiscal_year_start_month', '1', 'finance', datetime('now')
     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE branch_id = 'branch-main' AND key = 'finance.fiscal_year_start_month')`,
    `ALTER TABLE customers ADD COLUMN vat_account_number TEXT`,
    `ALTER TABLE customers ADD COLUMN personal_id TEXT`,
    `CREATE TABLE IF NOT EXISTS customer_messages (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'outbound',
      kind TEXT,
      subject TEXT,
      body TEXT NOT NULL,
      linked_entity_type TEXT,
      linked_entity_id TEXT,
      sent_at TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS debts (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      counterparty TEXT NOT NULL,
      customer_id TEXT,
      amount REAL NOT NULL,
      source TEXT NOT NULL,
      due_date TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      settled_at TEXT,
      created_by TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS debt_payments (
      id TEXT PRIMARY KEY,
      debt_id TEXT NOT NULL REFERENCES debts(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      source TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL
    )`,
    `ALTER TABLE products ADD COLUMN paid_from TEXT`,
    `ALTER TABLE products ADD COLUMN purchase_source TEXT`,
    `INSERT OR IGNORE INTO settings (branch_id, key, value, category, updated_at)
     SELECT 'branch-main', 'finance.opening_cash', '0', 'finance', datetime('now')
     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE branch_id = 'branch-main' AND key = 'finance.opening_cash')`,
    `INSERT OR IGNORE INTO settings (branch_id, key, value, category, updated_at)
     SELECT 'branch-main', 'finance.opening_bank', '0', 'finance', datetime('now')
     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE branch_id = 'branch-main' AND key = 'finance.opening_bank')`,
    `ALTER TABLE repairs ADD COLUMN customer_paid_from TEXT`,
    `ALTER TABLE repairs ADD COLUMN internal_paid_from TEXT`,
    // v0.7.26 — Repair-Kundenzahlung sauber ans Ledger anbinden (Slice 4):
    //   customer_payment_ledger_id = sourceId der aktiven REPAIR_PAYMENT-Buchung
    //     (fuer idempotentes reverse/repost bei Edit/Storno/Convert).
    //   customer_card_brand = Karten-Brand (normal/amex) fuer die Gebuehren-Rate
    //     beim (Re-)Posten einer Karten-Zahlung.
    `ALTER TABLE repairs ADD COLUMN customer_payment_ledger_id TEXT`,
    `ALTER TABLE repairs ADD COLUMN customer_card_brand TEXT`,
    `ALTER TABLE agent_transfers ADD COLUMN commission_type TEXT DEFAULT 'percent'`,
    `ALTER TABLE agent_transfers ADD COLUMN commission_value REAL`,
    `ALTER TABLE agent_transfers ADD COLUMN commission_paid_from TEXT`,
    // Plan §Agent §4: Teilzahlungen an Agent — settlement_paid_amount tracken.
    `ALTER TABLE agent_transfers ADD COLUMN settlement_paid_amount REAL DEFAULT 0`,
    `ALTER TABLE consignments ADD COLUMN sale_method TEXT`,
    `ALTER TABLE order_payments ADD COLUMN converted_to_invoice INTEGER DEFAULT 0`,
    // Stückzahl pro Produkt (User-Wunsch): Default 1, multipliziert in Lagerwert.
    `ALTER TABLE products ADD COLUMN quantity INTEGER DEFAULT 1`,
    // Quantity pro Invoice-Line — nur relevant wenn Produkt mehrere Stück hat.
    `ALTER TABLE invoice_lines ADD COLUMN quantity INTEGER DEFAULT 1`,
    // Orders nutzen jetzt Collection-Kategorien + Attribute (single source of truth).
    `ALTER TABLE orders ADD COLUMN category_id TEXT`,
    `ALTER TABLE orders ADD COLUMN attributes TEXT DEFAULT '{}'`,
    `ALTER TABLE orders ADD COLUMN condition TEXT`,
    `ALTER TABLE orders ADD COLUMN serial_number TEXT`,
    `ALTER TABLE orders ADD COLUMN existing_product_id TEXT`,
    // Multi-Line Items pro Order — User-Spec ORDER ITEMS SECTION (plural).
    `CREATE TABLE IF NOT EXISTS order_lines (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      product_id TEXT,
      description TEXT,
      quantity REAL NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_order_lines_order ON order_lines(order_id)`,
    // Plan §Order §Convert: Tax-Scheme + Rate per order_line persistieren —
    // sonst kennt Convert-to-Invoice die in OrderCreate gewählte Scheme nicht
    // und müsste den User erneut fragen (was Doppelbesteuerung verursachen kann).
    `ALTER TABLE order_lines ADD COLUMN tax_scheme TEXT`,
    `ALTER TABLE order_lines ADD COLUMN vat_rate REAL DEFAULT 0`,
    // Plan §Agent §Convert: Verlinkung Agent → Customer für Convert-to-Invoice.
    // Optional. Wird beim ersten Convert befüllt und danach wiederverwendet.
    `ALTER TABLE agents ADD COLUMN customer_id TEXT REFERENCES customers(id)`,
    // Plan §Repair §Item-Details: kategorie-basierte Item-Erfassung. Felder
    // ergänzen statt ersetzen, damit Legacy-Repairs ohne Kategorie weiter funktionieren.
    `ALTER TABLE repairs ADD COLUMN item_category_id TEXT`,
    `ALTER TABLE repairs ADD COLUMN item_attributes TEXT DEFAULT '{}'`,
    `ALTER TABLE repairs ADD COLUMN tax_scheme TEXT DEFAULT 'VAT_10'`,
    // Optionale Tax-Felder auf Order-Ebene (für die Pricing-Section)
    `ALTER TABLE orders ADD COLUMN tax_amount REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN payment_method TEXT`,
    `ALTER TABLE orders ADD COLUMN fully_paid INTEGER DEFAULT 0`,
    // GOLD_JEWELRY — 2026-05-17: umbenannt "Gold-Diamond Jewellery"; karat + color_type
    // kombiniert; +Bar/Coin (item_type), +Silver (karat); Diamond Weight neben Weight.
    // PLATINUM — +Platinum (karat). Diese Zeile läuft bei JEDEM Start: ihre Auswahl muss der aus
    // default-categories.ts gleichen, sonst nimmt der nächste Start die neue Option wieder weg.
    `UPDATE categories SET name = 'Gold-Diamond Jewellery', condition_options = '["Pre-Owned","Vintage"]', attributes = '[
      {"key":"weight","label":"Weight","type":"number","unit":"g","required":true,"showInList":true},
      {"key":"diamond_weight","label":"Diamond Weight","type":"number","unit":"ct","required":false,"showInList":true},
      {"key":"item_type","label":"Item Type","type":"select","options":["Ring","Bangle","Bracelet","Necklace","Earrings","Brooch","Bar","Coin"],"required":true,"showInList":true},
      {"key":"size","label":"Size","type":"text","required":false,"showInList":true},
      {"key":"karat","label":"Karat & Color","type":"select","options":["24K Yellow","22K Yellow","21K Yellow","18K Yellow","18K Rose","18K White","18K Mix","14K Yellow","14K Rose","14K White","14K Mix","Silver","Platinum"],"required":true,"showInList":true},
      {"key":"description","label":"Description","type":"text","required":false,"showInList":false}
    ]' WHERE id = 'cat-gold-jewelry'`,
    // 2026-05-17: 9K auch aus Gold-Diamond Jewellery entfernt — bestehende 9K-Produkte
    // auf 14K (gleiche Farbe) hochmigrieren.
    `UPDATE products SET attributes = json_set(attributes, '$.karat',
      REPLACE(json_extract(attributes, '$.karat'), '9K ', '14K ')
    )
    WHERE category_id = 'cat-gold-jewelry'
      AND json_extract(attributes, '$.karat') LIKE '9K %'`,
    // F10 — Die Umstellung bestehender Artikel „New" → „Pre-Owned" lief hier bei JEDEM Start und überschrieb seit
    // v0.6.7 (wieder „New" erlaubt, s. unten) jeden vom Benutzer gesetzten Zustand. Sie läuft jetzt einmal je
    // Datenbank, in `legacy-gold-condition.ts`.
    // Backfill: bestehende Produkte — alten karat (z.B. "18K") + color_type
    // (z.B. "Yellow Gold") zu einem Wert kombinieren ("18K Yellow"). Idempotent —
    // wirkt nur wenn karat noch im alten Format ohne Color-Suffix ist.
    `UPDATE products SET attributes = json_set(
      attributes,
      '$.karat',
      json_extract(attributes, '$.karat') || ' ' ||
        CASE json_extract(attributes, '$.color_type')
          WHEN 'Yellow Gold' THEN 'Yellow'
          WHEN 'Rose Gold'   THEN 'Rose'
          WHEN 'White Gold'  THEN 'White'
          WHEN 'Two-Tone'    THEN 'Mix'
          ELSE 'Yellow'
        END
    )
    WHERE category_id = 'cat-gold-jewelry'
      AND json_extract(attributes, '$.karat') IN ('24K','22K','21K','18K','14K','9K')`,
    // Pure-Gold-Sonderfall: 24K/22K/21K nur Yellow erlaubt — wenn der alte color_type
    // was anderes war (Rose/White/Mix), auf Yellow korrigieren.
    `UPDATE products SET attributes = json_set(attributes, '$.karat', '24K Yellow')
      WHERE category_id = 'cat-gold-jewelry'
        AND json_extract(attributes, '$.karat') LIKE '24K %'
        AND json_extract(attributes, '$.karat') != '24K Yellow'`,
    `UPDATE products SET attributes = json_set(attributes, '$.karat', '22K Yellow')
      WHERE category_id = 'cat-gold-jewelry'
        AND json_extract(attributes, '$.karat') LIKE '22K %'
        AND json_extract(attributes, '$.karat') != '22K Yellow'`,
    `UPDATE products SET attributes = json_set(attributes, '$.karat', '21K Yellow')
      WHERE category_id = 'cat-gold-jewelry'
        AND json_extract(attributes, '$.karat') LIKE '21K %'
        AND json_extract(attributes, '$.karat') != '21K Yellow'`,
    // color_type-Schlüssel entfernen — Info ist jetzt in karat.
    `UPDATE products SET attributes = json_remove(attributes, '$.color_type')
      WHERE category_id = 'cat-gold-jewelry'
        AND json_extract(attributes, '$.color_type') IS NOT NULL`,
    // BRANDED_GOLD_JEWELRY — 2026-05-17: karat + color_type kombiniert.
    categoryAttributesSql('cat-branded-gold-jewelry'),
    // ORIGINAL_GOLD_JEWELRY — 2026-05-17: karat + color_type kombiniert.
    categoryAttributesSql('cat-original-gold-jewelry'),
    // 2026-05-17: 9K aus Branded + Original entfernt — bestehende 9K-Produkte
    // auf 14K (gleiche Farbe) hochmigrieren, damit der Wert wieder in den Optionen liegt.
    `UPDATE products SET attributes = json_set(attributes, '$.karat',
      REPLACE(json_extract(attributes, '$.karat'), '9K ', '14K ')
    )
    WHERE category_id IN ('cat-branded-gold-jewelry', 'cat-original-gold-jewelry')
      AND json_extract(attributes, '$.karat') LIKE '9K %'`,
    // Backfill für beide Kategorien: alten karat + color_type kombinieren.
    `UPDATE products SET attributes = json_set(
      attributes,
      '$.karat',
      json_extract(attributes, '$.karat') || ' ' ||
        CASE json_extract(attributes, '$.color_type')
          WHEN 'Yellow Gold' THEN 'Yellow'
          WHEN 'Rose Gold'   THEN 'Rose'
          WHEN 'White Gold'  THEN 'White'
          WHEN 'Two-Tone'    THEN 'Mix'
          ELSE 'Yellow'
        END
    )
    WHERE category_id IN ('cat-branded-gold-jewelry', 'cat-original-gold-jewelry')
      AND json_extract(attributes, '$.karat') IN ('24K','22K','21K','18K','14K','9K')`,
    // Pure-Gold-Sonderfall: 24K/22K/21K → erzwungen Yellow.
    `UPDATE products SET attributes = json_set(attributes, '$.karat', '24K Yellow')
      WHERE category_id IN ('cat-branded-gold-jewelry', 'cat-original-gold-jewelry')
        AND json_extract(attributes, '$.karat') LIKE '24K %'
        AND json_extract(attributes, '$.karat') != '24K Yellow'`,
    `UPDATE products SET attributes = json_set(attributes, '$.karat', '22K Yellow')
      WHERE category_id IN ('cat-branded-gold-jewelry', 'cat-original-gold-jewelry')
        AND json_extract(attributes, '$.karat') LIKE '22K %'
        AND json_extract(attributes, '$.karat') != '22K Yellow'`,
    `UPDATE products SET attributes = json_set(attributes, '$.karat', '21K Yellow')
      WHERE category_id IN ('cat-branded-gold-jewelry', 'cat-original-gold-jewelry')
        AND json_extract(attributes, '$.karat') LIKE '21K %'
        AND json_extract(attributes, '$.karat') != '21K Yellow'`,
    // color_type entfernen — Info ist jetzt in karat.
    `UPDATE products SET attributes = json_remove(attributes, '$.color_type')
      WHERE category_id IN ('cat-branded-gold-jewelry', 'cat-original-gold-jewelry')
        AND json_extract(attributes, '$.color_type') IS NOT NULL`,
    // ORIGINAL_GOLD_JEWELRY — Included-Auswahl ohne Appraisal/Pouch.
    `UPDATE categories SET scope_options = '["Box","Certificate"]' WHERE id = 'cat-original-gold-jewelry'`,
    // ACCESSORY — Box/Papers raus aus Attributen (sind im Included-Multi-Select).
    categoryAttributesSql('cat-accessory'),
    // WATCH — 2026-05-17: "New" aus Condition entfernt (Unworn ist die korrekte Bezeichnung).
    `UPDATE categories SET condition_options = '["Unworn","Pre-Owned","Vintage"]' WHERE id = 'cat-watch'`,
    // Bestehende Watch-Produkte mit condition="New" auf "Unworn" umstellen.
    `UPDATE products SET condition = 'Unworn' WHERE category_id = 'cat-watch' AND condition = 'New'`,
    // WATCH — 2026-05-17: material erweitert + Diamonds/Description sortiert + Ref/Serial/Bezel optional.
    // 2026-06-03: 'diamonds' (Boolean) + 'movement' (Caliber) entfernt — laeuft bei jedem Start,
    //   setzt die Watch-Attribute idempotent neu, daher fallen die zwei Felder auch in bestehenden DBs weg.
    categoryAttributesSql('cat-watch'),
    // Remap altes Material auf neue Optionen (idempotent):
    // alt "Gold"      → "Solid Gold"
    // alt "Rose Gold" → "Solid Gold" + karat_color "18K Rose"
    // alt "White Gold"→ "Solid Gold" + karat_color "18K White"
    // alt "Two-Tone"  → "Two-Tone Steel/Gold"
    // alt "Steel" / "Platinum" / "Titanium" / "Ceramic" / "Bronze" / "Plated" bleiben gleich.
    `UPDATE products
      SET attributes = json_set(
        json_set(attributes, '$.material', 'Solid Gold'),
        '$.karat_color',
        COALESCE(json_extract(attributes, '$.karat_color'), '18K Yellow')
      )
      WHERE category_id = 'cat-watch'
        AND json_extract(attributes, '$.material') = 'Gold'`,
    `UPDATE products
      SET attributes = json_set(
        json_set(attributes, '$.material', 'Solid Gold'),
        '$.karat_color',
        COALESCE(json_extract(attributes, '$.karat_color'), '18K Rose')
      )
      WHERE category_id = 'cat-watch'
        AND json_extract(attributes, '$.material') = 'Rose Gold'`,
    `UPDATE products
      SET attributes = json_set(
        json_set(attributes, '$.material', 'Solid Gold'),
        '$.karat_color',
        COALESCE(json_extract(attributes, '$.karat_color'), '18K White')
      )
      WHERE category_id = 'cat-watch'
        AND json_extract(attributes, '$.material') = 'White Gold'`,
    `UPDATE products
      SET attributes = json_set(
        json_set(attributes, '$.material', 'Two-Tone Steel/Gold'),
        '$.karat_color',
        COALESCE(json_extract(attributes, '$.karat_color'), '18K Yellow')
      )
      WHERE category_id = 'cat-watch'
        AND json_extract(attributes, '$.material') = 'Two-Tone'`,
    // Backfill: bestehende Watch-Produkte deren universal-`name` leer ist,
    // bekommen `attributes.model` als Name übernommen (idempotent — wirkt nur
    // einmal pro Produkt, weil danach name != '').
    `UPDATE products SET name = json_extract(attributes, '$.model')
      WHERE category_id = 'cat-watch'
        AND (name IS NULL OR name = '')
        AND json_extract(attributes, '$.model') IS NOT NULL
        AND json_extract(attributes, '$.model') != ''`,
    // SPARE_PART — 2026-05-17: Box ergänzt; Material nach Karat+Color differenziert
    // plus Steel/Gold-Bicolor-Varianten.
    categoryAttributesSql('cat-spare-part'),
    // Backfill alter material-Werte → neue Options. 18K/14K → YG (Yellow als Default);
    // Two-Tone → Steel/18K YG; 9K wird auf 14K YG mapped.
    `UPDATE products SET attributes = json_set(attributes, '$.material', '18K YG')
      WHERE category_id = 'cat-spare-part' AND json_extract(attributes, '$.material') = '18K'`,
    `UPDATE products SET attributes = json_set(attributes, '$.material', '14K YG')
      WHERE category_id = 'cat-spare-part' AND json_extract(attributes, '$.material') = '14K'`,
    `UPDATE products SET attributes = json_set(attributes, '$.material', '14K YG')
      WHERE category_id = 'cat-spare-part' AND json_extract(attributes, '$.material') = '9K'`,
    `UPDATE products SET attributes = json_set(attributes, '$.material', 'Steel/18K YG')
      WHERE category_id = 'cat-spare-part' AND json_extract(attributes, '$.material') = 'Two-Tone'`,
    // Backfill: bestehende Spare-Part-Produkte — wenn `attributes.karat` einer
    // der neuen Material-Optionen entspricht, in `material` übernehmen
    // (überschreibt das alte Free-Text `material` nur wenn karat valide ist).
    // Idempotent: nach erstem Run ist karat zwar noch da, wirkt aber identisch.
    `UPDATE products
      SET attributes = json_set(
        attributes,
        '$.material',
        json_extract(attributes, '$.karat')
      )
      WHERE category_id = 'cat-spare-part'
        AND json_extract(attributes, '$.karat') IN ('Steel', 'Two-Tone', '18K', '14K', '9K')`,
    // Old free-text material das nicht in den neuen Optionen ist: in description anhängen,
    // damit die Info nicht verloren geht. Nur wenn material nach dem karat-Backfill
    // immer noch ein NICHT-valider Wert ist.
    `UPDATE products
      SET attributes = json_set(
        attributes,
        '$.description',
        COALESCE(json_extract(attributes, '$.description'), '') ||
          CASE WHEN COALESCE(json_extract(attributes, '$.description'), '') = '' THEN '' ELSE ' · ' END ||
          'Material (legacy): ' || json_extract(attributes, '$.material')
      )
      WHERE category_id = 'cat-spare-part'
        AND json_extract(attributes, '$.material') IS NOT NULL
        AND json_extract(attributes, '$.material') != ''
        AND json_extract(attributes, '$.material') NOT IN ('Steel', 'Two-Tone', '18K', '14K', '9K')
        AND COALESCE(json_extract(attributes, '$.description'), '') NOT LIKE '%Material (legacy):%'`,
    // Material aufräumen wenn nicht in den neuen Optionen — User wählt neu.
    `UPDATE products
      SET attributes = json_remove(attributes, '$.material')
      WHERE category_id = 'cat-spare-part'
        AND json_extract(attributes, '$.material') IS NOT NULL
        AND json_extract(attributes, '$.material') NOT IN ('Steel', 'Two-Tone', '18K', '14K', '9K')`,
    // Karat-Schlüssel entfernen — Daten sind jetzt in material (oder ignoriert).
    `UPDATE products
      SET attributes = json_remove(attributes, '$.karat')
      WHERE category_id = 'cat-spare-part'
        AND json_extract(attributes, '$.karat') IS NOT NULL`,
    // Backfill: Spare-Part-Produkte ohne `name` bekommen `attributes.model`.
    `UPDATE products SET name = json_extract(attributes, '$.model')
      WHERE category_id = 'cat-spare-part'
        AND (name IS NULL OR name = '')
        AND json_extract(attributes, '$.model') IS NOT NULL
        AND json_extract(attributes, '$.model') != ''`,
    // Backfill: Original-Gold-Jewelry-Produkte ohne `name` bekommen `attributes.model_name`.
    `UPDATE products SET name = json_extract(attributes, '$.model_name')
      WHERE category_id = 'cat-original-gold-jewelry'
        AND (name IS NULL OR name = '')
        AND json_extract(attributes, '$.model_name') IS NOT NULL
        AND json_extract(attributes, '$.model_name') != ''`,

    // ── Phase 0: Foundation per Boss Plan ──

    // Document-Sequences table (Plan §Settings §B)
    `CREATE TABLE IF NOT EXISTS document_sequences (
      doc_type TEXT PRIMARY KEY,
      prefix TEXT NOT NULL,
      next_number INTEGER NOT NULL DEFAULT 1,
      include_year INTEGER NOT NULL DEFAULT 1,
      padding INTEGER NOT NULL DEFAULT 6,
      updated_at TEXT NOT NULL,
      -- SYNC-SAFETY-A1 — das Jahr, zu dem next_number gehoert (nur der Transfer-Zaehler nutzt es).
      seq_year INTEGER
    )`,
    // Seed all document types from Plan
    `INSERT OR IGNORE INTO document_sequences (doc_type, prefix, next_number, include_year, padding, updated_at) VALUES
      ('INV',  'INV',  1, 1, 6, datetime('now')),
      ('PINV', 'PINV', 1, 1, 6, datetime('now')),
      ('PUR',  'PUR',  1, 1, 6, datetime('now')),
      ('PRET', 'PRET', 1, 1, 6, datetime('now')),
      ('RET',  'RET',  1, 1, 6, datetime('now')),
      ('REP',  'REP',  1, 1, 6, datetime('now')),
      ('AGD',  'AGD',  1, 1, 6, datetime('now')),
      ('LOA',  'LOA',  1, 1, 6, datetime('now')),
      ('PRD',  'PRD',  1, 1, 6, datetime('now')),
      ('PST',  'PST',  1, 1, 6, datetime('now')),
      ('PWD',  'PWD',  1, 1, 6, datetime('now')),
      ('CON',  'CON',  1, 1, 6, datetime('now')),
      ('EXP',  'EXP',  1, 1, 6, datetime('now')),
      ('OFF',  'OFF',  1, 1, 6, datetime('now')),
      ('TRF',  'TRF',  1, 1, 6, datetime('now'))
    `,

    // SKU-ALLOC §A4 — one counter per SKU stem, the same shape and for the same reason as
    // `document_sequences` above: a number that has been handed out is never handed out again,
    // and because the counter does not live in `products`, deleting a product cannot lower it.
    // No seed rows — a stem's counter is created on first use and initialised from history.
    SKU_SEQUENCES_DDL,

    // SYNC-SAFETY-A1 — was eine BESTEHENDE Datenbank braucht: die Tabelle mit dem Pull-Wasserstand
    // und die Jahresangabe am Dokumentzaehler. Beides steht in `a1-upgrade.ts`, damit genau diese
    // Anweisungen auch ein Test gegen eine echte Alt-Datenbank ausfuehren kann.
    ...A1_UPGRADE_SQL,
    // CENTRAL-C3A — der durable Nachweis fuer Fernauftraege. Additiv; er liegt bewusst in DIESER
    // Datenbank, damit er mit der Buchung in einer Transaktion committen kann.
    COMMAND_LEDGER_DDL,
    COMMAND_LEDGER_INDEX,

    // INVENTORY-SESSION — the worksheet of a stock-check run, so an inventory survives Save, closing
    // the window and restarting the app. Deliberately separate from `stock_checks`: that table is the
    // append-only record of what was observed, this one is the run in progress.
    INVENTORY_SESSION_DDL,
    INVENTORY_SESSION_ITEMS_DDL,
    // CENTRAL-UI-PARITY R6C — die Fassung eines Laufs (bestehende Datenbanken; neue haben sie im DDL).
    INVENTORY_SESSION_REVISION_UPGRADE,

    // The line under a history that existed before inventories did. Written by the FIRST boot that
    // gets here and never again, so an install upgrading into this feature does not open its first
    // inventory pre-filled with months of old verdicts.
    INVENTORY_BOOTSTRAP_DDL,
    INVENTORY_BOOTSTRAP_SEED,

    // Audit log table (Plan §History/Audit §4)
    `CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      branch_id TEXT,
      module TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      field_name TEXT,
      old_value TEXT,
      new_value TEXT,
      changed_by TEXT,
      changed_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_module ON audit_log(module)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_changed_at ON audit_log(changed_at)`,

    // Invoice-Edit-Revisionen (Line-Edit gebuchter Rechnungen). Jeder editInvoice-
    // Vorgang schreibt EINE Zeile mit Pflicht-Grund + vollem Vorher/Nachher-Snapshot
    // (Header + Zeilen + paid/status als JSON). revision laeuft je Invoice 1,2,3,…
    // Unveraenderbar (kein Update/Delete); ergaenzt das feld-weise audit_log um den
    // kompletten Belegzustand vor/nach dem Edit.
    `CREATE TABLE IF NOT EXISTS invoice_edits (
      id TEXT PRIMARY KEY,
      branch_id TEXT,
      invoice_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      reason TEXT NOT NULL,
      old_snapshot TEXT NOT NULL,
      new_snapshot TEXT NOT NULL,
      edited_by TEXT,
      edited_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_invoice_edits_invoice ON invoice_edits(invoice_id)`,

    // Phase 0.B: Tax-Scheme-Rename auf VAT_10 / ZERO / MARGIN (Plan §Tax §3)
    `UPDATE products SET tax_scheme = 'VAT_10' WHERE tax_scheme = 'standard'`,
    `UPDATE products SET tax_scheme = 'MARGIN' WHERE tax_scheme = 'margin'`,
    `UPDATE products SET tax_scheme = 'ZERO' WHERE tax_scheme = 'exempt'`,
    `UPDATE offers SET tax_scheme = 'VAT_10' WHERE tax_scheme = 'standard'`,
    `UPDATE offers SET tax_scheme = 'MARGIN' WHERE tax_scheme = 'margin'`,
    `UPDATE offers SET tax_scheme = 'ZERO' WHERE tax_scheme = 'exempt'`,
    `UPDATE offer_lines SET tax_scheme = 'VAT_10' WHERE tax_scheme = 'standard'`,
    `UPDATE offer_lines SET tax_scheme = 'MARGIN' WHERE tax_scheme = 'margin'`,
    `UPDATE offer_lines SET tax_scheme = 'ZERO' WHERE tax_scheme = 'exempt'`,
    `UPDATE invoices SET tax_scheme_snapshot = 'VAT_10' WHERE tax_scheme_snapshot = 'standard'`,
    `UPDATE invoices SET tax_scheme_snapshot = 'MARGIN' WHERE tax_scheme_snapshot = 'margin'`,
    `UPDATE invoices SET tax_scheme_snapshot = 'ZERO' WHERE tax_scheme_snapshot = 'exempt'`,
    `UPDATE invoice_lines SET tax_scheme = 'VAT_10' WHERE tax_scheme = 'standard'`,
    `UPDATE invoice_lines SET tax_scheme = 'MARGIN' WHERE tax_scheme = 'margin'`,
    `UPDATE invoice_lines SET tax_scheme = 'ZERO' WHERE tax_scheme = 'exempt'`,
    `UPDATE settings SET value = 'MARGIN' WHERE key = 'tax.default_scheme' AND value = 'margin'`,
    `UPDATE settings SET value = 'VAT_10' WHERE key = 'tax.default_scheme' AND value = 'standard'`,
    `UPDATE settings SET value = 'ZERO' WHERE key = 'tax.default_scheme' AND value = 'exempt'`,

    // ── Phase 1: Einkauf ──

    // Supplier Module (Plan §Supplier §2)
    `CREATE TABLE IF NOT EXISTS suppliers (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      address TEXT,
      notes TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_suppliers_branch ON suppliers(branch_id)`,

    // Purchases Module (Plan §Purchases §16 status)
    `CREATE TABLE IF NOT EXISTS purchases (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      purchase_number TEXT NOT NULL,
      supplier_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      total_amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      remaining_amount REAL NOT NULL DEFAULT 0,
      purchase_date TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases(supplier_id)`,
    `CREATE INDEX IF NOT EXISTS idx_purchases_branch ON purchases(branch_id)`,

    `CREATE TABLE IF NOT EXISTS purchase_lines (
      id TEXT PRIMARY KEY,
      purchase_id TEXT NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
      product_id TEXT,
      description TEXT,
      quantity REAL NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0
    )`,
    // Plan §Purchase §Tax: Input-VAT per Purchase-Line, damit sie gegen
    // Output-VAT in der Steuer-Abrechnung verrechnet werden kann.
    // Default tax_scheme=NULL ⇒ kein VAT (Backward-Compat für Altbestände).
    // MUSS NACH dem CREATE stehen: auf frischen DBs scheiterte das ALTER sonst
    // mit "no such table" und die Tabelle entstand OHNE die VAT-Spalten.
    `ALTER TABLE purchase_lines ADD COLUMN tax_scheme TEXT`,
    `ALTER TABLE purchase_lines ADD COLUMN vat_rate REAL DEFAULT 0`,
    `ALTER TABLE purchase_lines ADD COLUMN vat_amount REAL DEFAULT 0`,

    `CREATE TABLE IF NOT EXISTS purchase_payments (
      id TEXT PRIMARY KEY,
      purchase_id TEXT NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      reference TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    )`,

    // Purchase Returns (Plan §Purchase Returns §3)
    `CREATE TABLE IF NOT EXISTS purchase_returns (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      return_number TEXT NOT NULL,
      purchase_id TEXT NOT NULL,
      supplier_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      total_amount REAL NOT NULL DEFAULT 0,
      return_date TEXT NOT NULL,
      refund_method TEXT,
      refund_amount REAL NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS purchase_return_lines (
      id TEXT PRIMARY KEY,
      return_id TEXT NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
      purchase_line_id TEXT,
      product_id TEXT,
      quantity REAL NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL DEFAULT 0
    )`,

    // Expenses Module (Plan §Expenses §5)
    `CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      expense_number TEXT NOT NULL,
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL,
      expense_date TEXT NOT NULL,
      description TEXT,
      related_module TEXT,
      related_entity_id TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category)`,
    `CREATE INDEX IF NOT EXISTS idx_expenses_branch ON expenses(branch_id)`,

    // ── Phase 2: Sales-Refactor (Plan §Sales §2, §16) ──
    // Neue Invoice-Status: DRAFT / PARTIAL / FINAL / CANCELLED
    `UPDATE invoices SET status = 'DRAFT' WHERE status = 'draft'`,
    `UPDATE invoices SET status = 'PARTIAL' WHERE status = 'issued' OR status = 'partially_paid'`,
    `UPDATE invoices SET status = 'FINAL' WHERE status = 'paid'`,
    `UPDATE invoices SET status = 'CANCELLED' WHERE status = 'cancelled'`,

    // Sales Returns (Plan §Returns §3)
    `CREATE TABLE IF NOT EXISTS sales_returns (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      return_number TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'REQUESTED',
      total_amount REAL NOT NULL DEFAULT 0,
      vat_corrected REAL NOT NULL DEFAULT 0,
      return_date TEXT NOT NULL,
      refund_method TEXT,
      refund_amount REAL NOT NULL DEFAULT 0,
      product_disposition TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS sales_return_lines (
      id TEXT PRIMARY KEY,
      return_id TEXT NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
      invoice_line_id TEXT,
      product_id TEXT,
      quantity REAL NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      vat_amount REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sales_returns_invoice ON sales_returns(invoice_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sales_returns_branch ON sales_returns(branch_id)`,
    // Refund-Tracking: getrennt zwischen "geschuldete Rückzahlung" (refund_amount)
    // und "tatsächlich gezahlt" (refund_paid_amount). Ein Return kann offen sein
    // (Ware retour, Geld noch nicht zurück).
    // MUSS NACH dem CREATE stehen: auf frischen DBs scheiterte das ALTER sonst
    // mit "no such table" und die Tabelle entstand OHNE die Refund-Spalten.
    `ALTER TABLE sales_returns ADD COLUMN refund_paid_amount REAL DEFAULT 0`,
    `ALTER TABLE sales_returns ADD COLUMN refund_paid_date TEXT`,
    `ALTER TABLE sales_returns ADD COLUMN refund_status TEXT DEFAULT 'NOT_REFUNDED'`,
    `ALTER TABLE sales_returns ADD COLUMN reason TEXT`,

    // Credit Notes (Storno-Rechnungen) — eigenständige Steuerurkunde, 1:1 zu Sales Return
    // Industry standard (SAP/DATEV/Xero/QuickBooks): jeder Return erzeugt automatisch eine Credit Note
    // mit eigener Nummer (CN-YYYY-NNNNN), die in der Customer-/Invoice-History klickbar verlinkt ist.
    `CREATE TABLE IF NOT EXISTS credit_notes (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      credit_note_number TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      sales_return_id TEXT,
      customer_id TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      total_amount REAL NOT NULL DEFAULT 0,
      vat_amount REAL NOT NULL DEFAULT 0,
      cash_refund_amount REAL NOT NULL DEFAULT 0,
      receivable_cancel_amount REAL NOT NULL DEFAULT 0,
      refund_method TEXT,
      reason TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_credit_notes_invoice ON credit_notes(invoice_id)`,
    `CREATE INDEX IF NOT EXISTS idx_credit_notes_customer ON credit_notes(customer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_credit_notes_branch ON credit_notes(branch_id)`,
    `CREATE INDEX IF NOT EXISTS idx_credit_notes_return ON credit_notes(sales_return_id)`,
    // Seed credit note doc-type sequence
    `INSERT OR IGNORE INTO document_sequences (doc_type, prefix, next_number, include_year, padding, updated_at)
     VALUES ('CN', 'CN', 1, 1, 6, datetime('now'))`,

    // ── Phase 4: Banking + Partner (Plan §Banking §10 Transfers, §Partner) ──

    // Bank Transfers (Cash↔Bank) — Plan §Banking §10
    `CREATE TABLE IF NOT EXISTS bank_transfers (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      amount REAL NOT NULL,
      direction TEXT NOT NULL,
      transfer_date TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_bank_transfers_branch ON bank_transfers(branch_id)`,

    // Partners (Plan §Partner)
    `CREATE TABLE IF NOT EXISTS partners (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      share_percentage REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_partners_branch ON partners(branch_id)`,

    // Partner Transactions (PST, PWD, Profit Distribution)
    `CREATE TABLE IF NOT EXISTS partner_transactions (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      transaction_number TEXT NOT NULL,
      type TEXT NOT NULL,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      transaction_date TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_partner_tx_partner ON partner_transactions(partner_id)`,
    `CREATE INDEX IF NOT EXISTS idx_partner_tx_branch ON partner_transactions(branch_id)`,

    // ── Phase 7: Rollen-Rename (Plan §Users §4) ──
    `UPDATE user_branches SET role = 'ADMIN' WHERE role = 'owner'`,
    `UPDATE user_branches SET role = 'MANAGER' WHERE role = 'manager'`,
    `UPDATE user_branches SET role = 'SALES' WHERE role = 'sales' OR role = 'viewer'`,
    `UPDATE user_branches SET role = 'ACCOUNTANT' WHERE role = 'backoffice'`,

    // ── Phase 5: Production & Consumption (Plan §Production) ──
    `CREATE TABLE IF NOT EXISTS production_records (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      record_number TEXT NOT NULL,
      production_date TEXT NOT NULL,
      total_value REAL NOT NULL DEFAULT 0,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'CONFIRMED',
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS production_inputs (
      id TEXT PRIMARY KEY,
      record_id TEXT NOT NULL REFERENCES production_records(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL,
      product_snapshot TEXT,
      input_value REAL NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS production_outputs (
      id TEXT PRIMARY KEY,
      record_id TEXT NOT NULL REFERENCES production_records(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL,
      output_value REAL NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_production_branch ON production_records(branch_id)`,

    // ── Phase 3: Product-Struktur (Plan §Product §5 source_type) ──
    `ALTER TABLE products ADD COLUMN source_type TEXT NOT NULL DEFAULT 'OWN'`,
    // STARTUP-MIGRATION-INTEGRITY — die Herkunfts-Korrekturen (CONSIGNMENT/AGENT) laufen nicht mehr bei jedem Start:
    // einmal je Datenbank, in `legacy-stock-repair.ts`.

    // ── Phase 7.B: Loan Module (Plan §Loan §4) — LOA-Prefix numbering ──
    `ALTER TABLE debts ADD COLUMN loan_number TEXT`,

    // ── Phase 7.C: Plan canonical status values ──
    // Migrations deaktiviert — Plan-Canonicals (IN_STOCK/SOLD/RECEIVED/OPEN/REPAID/RETAIL/etc.)
    // werden NUR für neue Records geschrieben. Alte lowercase-Werte (in_stock/sold/open/settled/
    // received/active/collector) bleiben bestehen. canonical*Status() Helper in types.ts normalisieren
    // beim Lesen. So brechen keine bestehenden Vergleiche im UI-Code.

    // ── Phase 8: Vollständige Zahlungsfluss-Automation (10 Features) ──
    // #1 Repair Customer Charge Payment
    `ALTER TABLE repairs ADD COLUMN customer_paid_amount REAL DEFAULT 0`,
    `ALTER TABLE repairs ADD COLUMN customer_payment_status TEXT DEFAULT 'UNPAID'`,
    `ALTER TABLE repairs ADD COLUMN customer_payment_method TEXT`,
    `ALTER TABLE repairs ADD COLUMN customer_payment_date TEXT`,
    // #2 Consignment Partial Payouts
    `ALTER TABLE consignments ADD COLUMN payout_paid_amount REAL DEFAULT 0`,
    // payoutStatus erweitert: pending → partial → paid (Spalte existiert bereits)
    // #3 Supplier Credit Balance Ledger
    `CREATE TABLE IF NOT EXISTS supplier_credits (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      supplier_id TEXT NOT NULL,
      source_return_id TEXT,
      source_purchase_id TEXT,
      amount REAL NOT NULL,
      used_amount REAL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'OPEN',
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_supplier_credits_supplier ON supplier_credits(supplier_id, status)`,
    // #4 Metal Payment-Integration (Tabelle: precious_metals)
    `ALTER TABLE precious_metals ADD COLUMN paid_amount REAL DEFAULT 0`,
    `ALTER TABLE precious_metals ADD COLUMN payment_status TEXT DEFAULT 'UNPAID'`,
    `CREATE TABLE IF NOT EXISTS metal_payments (
      id TEXT PRIMARY KEY,
      metal_id TEXT NOT NULL REFERENCES precious_metals(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_metal_payments_metal ON metal_payments(metal_id)`,
    // #5 Agent Settlement Payment History
    `CREATE TABLE IF NOT EXISTS agent_settlement_payments (
      id TEXT PRIMARY KEY,
      transfer_id TEXT NOT NULL REFERENCES agent_transfers(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_agent_settlement_pmt_transfer ON agent_settlement_payments(transfer_id)`,
    // #6 Expense Status Field
    `ALTER TABLE expenses ADD COLUMN status TEXT DEFAULT 'PAID'`,
    // #6b Expense Partial-Payment-Tracking (Plan §Expenses §Pay-Later)
    `ALTER TABLE expenses ADD COLUMN paid_amount REAL DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS expense_payments (
      id TEXT PRIMARY KEY,
      expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      reference TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_expense_pmt_expense ON expense_payments(expense_id)`,
    // Slice A (Credit-gegen-Expense) — reference haelt bei method='credit' die supplier_credits.id,
    // analog purchase_payments.reference. ALTER-vor-CREATE: Fresh-Install hat die Spalte schon aus
    // dem CREATE oben (→ ALTER wirft "duplicate column", wird in runMigrations geschluckt = idempotent);
    // bestehende DBs bekommen sie hier. NULL fuer alle Alt-Zeilen (cash/bank/benefit haben kein reference).
    `ALTER TABLE expense_payments ADD COLUMN reference TEXT`,
    // Backfill: bestehende PAID-Expenses auf paid_amount = amount setzen,
    // damit sie nicht als „offen" in /payables erscheinen.
    `UPDATE expenses SET paid_amount = amount WHERE status = 'PAID' AND paid_amount = 0`,
    // #7 Production Cost Tracking + Status (production_records existiert)
    `ALTER TABLE production_records ADD COLUMN status TEXT DEFAULT 'COMPLETED'`,
    `ALTER TABLE production_records ADD COLUMN labor_cost REAL DEFAULT 0`,
    `ALTER TABLE production_records ADD COLUMN overhead_cost REAL DEFAULT 0`,
    `ALTER TABLE production_records ADD COLUMN total_cost REAL DEFAULT 0`,
    // #8 Partner Distribution Payment Status
    `ALTER TABLE partner_transactions ADD COLUMN payment_status TEXT DEFAULT 'PAID'`,
    `ALTER TABLE partner_transactions ADD COLUMN paid_at_actual TEXT`,
    // #9 Bank-Transfer Auto-Sync — keine Schema-Änderung, nur Logik
    // #10 Offer ↔ Invoice Roundtrip
    `ALTER TABLE offers ADD COLUMN invoice_id TEXT`,
    // #11 Own-Item Repair: Repairs sollen entweder Kundenreparatur (CUSTOMER) sein
    // oder eigenes Inventar-Repair (OWN) — letztere ohne Client/Charge, Cost geht
    // direkt auf das Produkt. Default für Bestand = CUSTOMER (kein Datenverlust).
    `ALTER TABLE repairs ADD COLUMN repair_scope TEXT DEFAULT 'CUSTOMER'`,
    // #12 External-Repair Supplier-Link: Workshop/Goldsmith ist nun ein normaler
    // Supplier (FK), nicht mehr ein freier Text. Repair-Cost mit offener Zahlung
    // erscheint dann beim jeweiligen Supplier in den Payables. Bestehende Repairs
    // behalten external_vendor als Free-Text (Fallback in UI).
    `ALTER TABLE repairs ADD COLUMN workshop_supplier_id TEXT REFERENCES suppliers(id)`,
    `ALTER TABLE expenses ADD COLUMN supplier_id TEXT REFERENCES suppliers(id)`,
    `CREATE INDEX IF NOT EXISTS idx_expenses_supplier ON expenses(supplier_id)`,

    // ── Phase 9: Central Financial Ledger (SSOT) — ZIEL.md §3a ──
    // Doppelte Buchführung. Pro transaction_id gilt SUM(DEBIT) = SUM(CREDIT).
    // Immutable: keine UPDATEs/DELETEs. Korrektur via reverses_entry_id.
    // Schreibpfad ausschließlich über core/ledger/posting.ts.
    `CREATE TABLE IF NOT EXISTS ledger_entries (
      id                  TEXT PRIMARY KEY,
      branch_id           TEXT NOT NULL,
      tenant_id           TEXT,
      entry_no            INTEGER NOT NULL,
      transaction_id      TEXT NOT NULL,
      occurred_at         TEXT NOT NULL,
      recorded_at         TEXT NOT NULL,
      account             TEXT NOT NULL,
      direction           TEXT NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
      amount              REAL NOT NULL CHECK (amount >= 0),
      currency            TEXT NOT NULL DEFAULT 'BHD',
      counterparty_type   TEXT,
      counterparty_id     TEXT,
      source_module       TEXT NOT NULL,
      source_id           TEXT NOT NULL,
      source_line_id      TEXT,
      reverses_entry_id   TEXT REFERENCES ledger_entries(id),
      tax_scheme_snapshot TEXT,
      vat_rate_snapshot   REAL,
      metadata_json       TEXT,
      created_by          TEXT NOT NULL,
      created_at          TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_branch_account_date ON ledger_entries(branch_id, account, occurred_at)`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_transaction ON ledger_entries(transaction_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_source ON ledger_entries(source_module, source_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_counterparty ON ledger_entries(counterparty_type, counterparty_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_branch_no ON ledger_entries(branch_id, entry_no)`,

    // Sequenzcounter pro Branch — entry_no monoton, gap-frei, vergeben in postEntries().
    `CREATE TABLE IF NOT EXISTS ledger_sequence (
      branch_id   TEXT PRIMARY KEY,
      next_no     INTEGER NOT NULL DEFAULT 1,
      updated_at  TEXT NOT NULL
    )`,

    // ── Recurring Expense Templates ──
    // Wiederkehrende Fixkosten (Miete, Gehalt, Strom, etc.). Ein Template
    // erzeugt monatlich am `day_of_month` (1..31, am Monatsende geclampt) eine
    // konkrete Expense via Generator. `last_generated_period` ('YYYY-MM') sorgt
    // fuer Idempotenz — Catch-up holt fehlende Monate seit Start auto nach.
    `CREATE TABLE IF NOT EXISTS recurring_expense_templates (
      id                    TEXT PRIMARY KEY,
      branch_id             TEXT NOT NULL REFERENCES branches(id),
      category              TEXT NOT NULL,
      amount                REAL NOT NULL,
      payment_method        TEXT NOT NULL DEFAULT 'bank',
      pay_now_default       INTEGER NOT NULL DEFAULT 0,    -- 0 = PENDING (Payable), 1 = sofort PAID
      description           TEXT,
      day_of_month          INTEGER NOT NULL DEFAULT 1,
      start_date            TEXT NOT NULL,                  -- YYYY-MM-DD
      end_date              TEXT,                           -- YYYY-MM-DD; NULL = unbefristet
      active                INTEGER NOT NULL DEFAULT 1,
      last_generated_period TEXT,                           -- letzter erzeugter Monat als 'YYYY-MM'
      supplier_id           TEXT REFERENCES suppliers(id),
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL,
      created_by            TEXT REFERENCES users(id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_recurring_exp_branch_active ON recurring_expense_templates(branch_id, active)`,

    // Generierte Expense-Instanz traegt FK aufs Template (NULL = manuell erstellt).
    `ALTER TABLE expenses ADD COLUMN recurring_template_id TEXT REFERENCES recurring_expense_templates(id)`,
    `CREATE INDEX IF NOT EXISTS idx_expenses_recurring_template ON expenses(recurring_template_id)`,

    // ── Employees ──
    // Mitarbeiter-Stammdaten (separat von users — nicht jeder Mitarbeiter braucht
    // einen Login). Optionaler `user_id` Link wenn der Mitarbeiter auch Login hat.
    `CREATE TABLE IF NOT EXISTS employees (
      id                  TEXT PRIMARY KEY,
      branch_id           TEXT NOT NULL REFERENCES branches(id),
      name                TEXT NOT NULL,
      role                TEXT,                   -- 'Sales', 'Repair Tech', 'Manager', 'Admin', etc. (free text)
      employment_status   TEXT NOT NULL DEFAULT 'active',  -- 'active', 'on_leave', 'inactive'
      base_salary         REAL,                   -- monatliches Base-Gehalt (BHD), optional
      phone               TEXT,
      email               TEXT,
      notes               TEXT,
      user_id             TEXT REFERENCES users(id),  -- optional: verknuepfter Login-User
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL,
      created_by          TEXT REFERENCES users(id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_employees_branch_status ON employees(branch_id, employment_status)`,
    `CREATE INDEX IF NOT EXISTS idx_employees_user ON employees(user_id)`,

    // Salary-Expenses koppeln per employee_id; Pflichtfeld nur in der UI
    // (Schema NULL-fähig, damit Bestands-Salary-Expenses ohne Migration weiterleben).
    `ALTER TABLE expenses ADD COLUMN employee_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_expenses_employee ON expenses(employee_id)`,

    // Recurring-Template kann ein Salary-Template sein → traegt employee_id durch.
    `ALTER TABLE recurring_expense_templates ADD COLUMN employee_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_recurring_exp_employee ON recurring_expense_templates(employee_id)`,

    // ── Staff-Feld auf Domain-Records (Wave 2) ──
    // EIN einheitliches Feld pro Record: welcher Mitarbeiter den Vorgang gemacht hat.
    // Separat von audit `created_by` (= eingeloggter User) damit der Owner auch
    // Records "im Namen von Ahmed" anlegen kann.
    `ALTER TABLE invoices ADD COLUMN staff_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_invoices_staff ON invoices(staff_id)`,
    `ALTER TABLE repairs ADD COLUMN staff_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_repairs_staff ON repairs(staff_id)`,

    // Wave-4 — Staff-Feld auf weiteren Domain-Tabellen.
    `ALTER TABLE purchases ADD COLUMN staff_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_purchases_staff ON purchases(staff_id)`,
    `ALTER TABLE agent_transfers ADD COLUMN staff_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_agent_transfers_staff ON agent_transfers(staff_id)`,
    `ALTER TABLE consignments ADD COLUMN staff_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_consignments_staff ON consignments(staff_id)`,
    `ALTER TABLE sales_returns ADD COLUMN staff_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_sales_returns_staff ON sales_returns(staff_id)`,
    `ALTER TABLE debts ADD COLUMN staff_id TEXT REFERENCES employees(id)`,
    `CREATE INDEX IF NOT EXISTS idx_debts_staff ON debts(staff_id)`,

    // Stock-Lots (Phase 1) — pro Purchase-Line ein Lot mit eigenem unit_cost,
    // damit Sales den korrekten Cost-Snapshot ziehen koennen statt das einzige
    // products.purchase_price-Feld zu ueberschreiben.
    `CREATE TABLE IF NOT EXISTS stock_lots (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      product_id TEXT NOT NULL REFERENCES products(id),
      purchase_id TEXT REFERENCES purchases(id) ON DELETE SET NULL,
      purchase_line_id TEXT REFERENCES purchase_lines(id) ON DELETE SET NULL,
      unit_cost REAL NOT NULL,
      qty_total REAL NOT NULL,
      qty_remaining REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      acquired_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_stock_lots_product ON stock_lots(product_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_lots_purchase ON stock_lots(purchase_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_lots_purchase_line ON stock_lots(purchase_line_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_lots_status ON stock_lots(status)`,
    `ALTER TABLE invoice_lines ADD COLUMN lot_id TEXT REFERENCES stock_lots(id)`,
    `CREATE INDEX IF NOT EXISTS idx_invoice_lines_lot ON invoice_lines(lot_id)`,

    // Repair-Lot-Verknuepfung (Weg A Phase 5d Refinement) — User waehlt
    // explizit welchen Lot der OWN-Item-Repair kapitalisiert. Fallback: aeltester
    // ACTIVE Lot des Produkts (FIFO-konsistent).
    `ALTER TABLE repairs ADD COLUMN lot_id TEXT REFERENCES stock_lots(id)`,
    `CREATE INDEX IF NOT EXISTS idx_repairs_lot ON repairs(lot_id)`,

    // 2026-05-16 — Optischer Marker fuer Final-Invoices ("Special" vs "Normal").
    // 1 = Special (Display mit Punkt-Praefix: `.000021` / `.Repair-000021`),
    // 0/NULL = Normal (`000021` / `Repair-000021`). Reine Anzeige; keine
    // Buchungslogik aendert sich. User waehlt beim Convert/Finalize.
    `ALTER TABLE invoices ADD COLUMN special_mark INTEGER DEFAULT 0`,

    // STARTUP-MIGRATION-INTEGRITY — die Bestandskorrekturen vom 2026-05-16/17 (Status-, Einstand-Backfill der
    // Kommission, Stock-Lot-Reconciliation Schritt 1–3) liefen hier bei JEDEM Start und rechneten Lose und Mengen aus
    // Rechnungszeilen neu. Sie laufen jetzt einmal je Datenbank, in `legacy-stock-repair.ts`.

    // Plan §Image-Duplicate-Detection — 16-stelliger Hex pHash (64 bit DCT).
    // Befüllt von createProduct/updateProduct + Lazy-Backfill in loadProducts.
    `ALTER TABLE products ADD COLUMN image_hash TEXT`,

    // Plan §AI-Embedding — gpt-4o-mini Vision-Description + text-embedding-3-small
    // Vektor (1536 Dim, JSON-serialisiert). Primärsignal für Image-Duplicate-
    // Detection ab v0.1.32; pHash bleibt als Offline-Fallback.
    `ALTER TABLE products ADD COLUMN image_description TEXT`,
    `ALTER TABLE products ADD COLUMN image_embedding TEXT`,

    // ── AI-Learning (2026-05-18, v0.1.41) ──
    // Snapshot dessen was die AI beim letzten Identify vorgeschlagen hat (JSON).
    // ai_corrections speichert eine Liste von Feld-Korrekturen die der User
    // gemacht hat (Diff gegen Snapshot). Wird beim naechsten Identify als
    // Few-Shot-Example reingegeben damit die AI aus deinen Bestaetigungen lernt.
    `ALTER TABLE products ADD COLUMN ai_identified_snapshot TEXT`,
    `ALTER TABLE products ADD COLUMN ai_corrections TEXT`,
    `ALTER TABLE products ADD COLUMN ai_confirmed_at TEXT`,

    // ── Scrap Gold Quick Trade ──
    // Direkter Altgold-Handel (Kunde → wir → Händler). Nur der Spread (sale - purchase)
    // wird als REVENUE gebucht; Brutto-Preise bleiben als Audit-Trail auf der Row.
    `CREATE TABLE IF NOT EXISTS scrap_trades (
      id                       TEXT PRIMARY KEY,
      branch_id                TEXT NOT NULL REFERENCES branches(id),
      trade_number             TEXT NOT NULL,
      seller_name              TEXT NOT NULL,
      seller_phone             TEXT,
      seller_customer_id       TEXT REFERENCES customers(id),
      buyer_name               TEXT NOT NULL,
      buyer_phone              TEXT,
      buyer_supplier_id        TEXT REFERENCES suppliers(id),
      weight_grams             REAL NOT NULL,
      karat                    TEXT NOT NULL,
      purchase_price           REAL NOT NULL,
      sale_price               REAL NOT NULL,
      profit                   REAL NOT NULL,
      payment_method_purchase  TEXT DEFAULT 'cash',
      payment_method_sale      TEXT DEFAULT 'cash',
      trade_date               TEXT NOT NULL,
      notes                    TEXT,
      images_purchase          TEXT DEFAULT '[]',
      images_sale              TEXT DEFAULT '[]',
      status                   TEXT DEFAULT 'completed',
      created_at               TEXT NOT NULL,
      updated_at               TEXT NOT NULL,
      created_by               TEXT REFERENCES users(id),
      version                  INTEGER DEFAULT 1,
      sync_status              TEXT DEFAULT 'synced',
      UNIQUE(branch_id, trade_number)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_scrap_trades_branch ON scrap_trades(branch_id)`,
    `CREATE INDEX IF NOT EXISTS idx_scrap_trades_date ON scrap_trades(trade_date)`,
    `CREATE INDEX IF NOT EXISTS idx_scrap_trades_status ON scrap_trades(status)`,

    // Scrap Trade Lines — Multi-Item-Support. Ein Trade kann mehrere Goldstücke
    // mit eigenen Weight/Karat/Preisen umfassen. Aggregat-Felder auf scrap_trades
    // (weight_grams, karat, purchase_price, sale_price, profit) werden zu Summen
    // bzw. 'mixed' für karat bei Multi-Line. Photos sind PRO Item, nicht pro Trade.
    `CREATE TABLE IF NOT EXISTS scrap_trade_lines (
      id              TEXT PRIMARY KEY,
      scrap_trade_id  TEXT NOT NULL REFERENCES scrap_trades(id) ON DELETE CASCADE,
      position        INTEGER DEFAULT 1,
      weight_grams    REAL NOT NULL,
      karat           TEXT NOT NULL,
      purchase_price  REAL NOT NULL,
      sale_price      REAL NOT NULL,
      profit          REAL NOT NULL,
      notes           TEXT,
      images_purchase TEXT DEFAULT '[]',
      images_sale     TEXT DEFAULT '[]',
      created_at      TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_scrap_lines_trade ON scrap_trade_lines(scrap_trade_id)`,

    // Scrap Trade Payments — Split-Payments. Pro Trade können MEHRERE Payments
    // mit verschiedenen Methoden gebucht werden (z.B. 200 Cash + 300 Benefit zum
    // Seller, 300 Cash + 600 Bank vom Buyer). Sum(OUT) muss SUM(lines.purchase)
    // entsprechen, Sum(IN) muss SUM(lines.sale) entsprechen.
    `CREATE TABLE IF NOT EXISTS scrap_trade_payments (
      id              TEXT PRIMARY KEY,
      scrap_trade_id  TEXT NOT NULL REFERENCES scrap_trades(id) ON DELETE CASCADE,
      direction       TEXT NOT NULL CHECK (direction IN ('OUT','IN')),
      method          TEXT NOT NULL DEFAULT 'cash',
      amount          REAL NOT NULL,
      position        INTEGER DEFAULT 1,
      created_at      TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_scrap_pmt_trade ON scrap_trade_payments(scrap_trade_id, direction)`,

    // CPR (Bahrain ID) + ID-Card-Bild als Felder am Supplier — fuer
    // Purchase-Print-PDFs (Beleg-Block bei Altgold-/Used-Watch-Ankaeufen).
    `ALTER TABLE suppliers ADD COLUMN cpr TEXT`,
    `ALTER TABLE suppliers ADD COLUMN cpr_image TEXT`,

    // CUSTOMER-SUPPLIER-ROLE-LINK — dieselbe reale Person/Firma kann Kunde UND Lieferant sein. Die
    // Lieferanten-Rolle bekommt ihre EIGENE Kennung (alle Einkaeufe, Verbindlichkeiten, Zahlungen und
    // Buchungen haengen weiter an `supplier_id` / Gegenpartei SUPPLIER) und zeigt nur explizit auf die
    // Kunden-Rolle, aus der sie angelegt wurde. Keine Verrechnung, keine gemeinsame Kennung, keine
    // Verbindung ueber Name/Telefon. Hoechstens EINE Lieferanten-Rolle je Kunde und Filiale — der
    // Index ist die Sperre gegen einen Doppelversuch, nicht die Maske.
    `ALTER TABLE suppliers ADD COLUMN linked_customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_linked_customer ON suppliers(branch_id, linked_customer_id) WHERE linked_customer_id IS NOT NULL`,

    // Audit-Snapshot der Supplier-Daten zum Zeitpunkt des Purchase-Create.
    // Salesforce-Pattern: vermeidet rueckwirkende Aenderungen am gedruckten
    // Beleg wenn der Supplier-Datensatz spaeter editiert/geloescht wird.
    `ALTER TABLE purchases ADD COLUMN supplier_snapshot TEXT`,

    // ─── Repair Multi-Line + Gold-Flow (Plan repair-multi-supplier) ────
    // Pro Repair koennen N Work-Lines existieren, je 1 externe Line erzeugt
    // beim Status-Wechsel auf IN_PROGRESS eine eigene Expense. Stand-Heute-
    // Single-Supplier-Repairs werden ueber das Backfill-INSERT weiter unten
    // automatisch in eine repair_lines-Zeile migriert.
    `CREATE TABLE IF NOT EXISTS repair_lines (
      id           TEXT PRIMARY KEY,
      branch_id    TEXT NOT NULL,
      repair_id    TEXT NOT NULL REFERENCES repairs(id) ON DELETE CASCADE,
      position     INTEGER NOT NULL,
      supplier_id  TEXT REFERENCES suppliers(id),
      work_type    TEXT,
      description  TEXT,
      cost_amount  REAL NOT NULL DEFAULT 0,
      expense_id   TEXT REFERENCES expenses(id),
      status       TEXT NOT NULL DEFAULT 'OPEN',
      due_date     TEXT,
      notes        TEXT,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      UNIQUE(repair_id, position)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_repair_lines_repair ON repair_lines(repair_id)`,
    `CREATE INDEX IF NOT EXISTS idx_repair_lines_supplier ON repair_lines(supplier_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_repair_lines_expense ON repair_lines(expense_id)`,

    // Gold-Payable: Workshop hat eigenes Gold im Repair verwendet → wir schulden
    // X Gramm in Karat Y. Settlement entweder durch Gold-Return aus precious_metals
    // ODER durch Umrechnung in BHD (settlement_expense_id verlinkt die erzeugte
    // Expense). Direction zukunftssicher fuer "they_owe" Fall (selten — wenn der
    // Workshop unser Gold genommen hat ohne es zu verwenden).
    `CREATE TABLE IF NOT EXISTS gold_payables (
      id                    TEXT PRIMARY KEY,
      branch_id             TEXT NOT NULL,
      supplier_id           TEXT NOT NULL REFERENCES suppliers(id),
      source_repair_id      TEXT REFERENCES repairs(id) ON DELETE CASCADE,
      source_repair_line_id TEXT REFERENCES repair_lines(id) ON DELETE SET NULL,
      direction             TEXT NOT NULL DEFAULT 'we_owe',
      weight_grams          REAL NOT NULL,
      karat                 TEXT NOT NULL,
      settlement_type       TEXT NOT NULL,
      fulfilled_grams       REAL NOT NULL DEFAULT 0,
      settlement_expense_id TEXT REFERENCES expenses(id),
      status                TEXT NOT NULL DEFAULT 'OPEN',
      notes                 TEXT,
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gold_payables_supplier ON gold_payables(supplier_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_gold_payables_source ON gold_payables(source_repair_id)`,

    // Customer-Gold-Credit: Kunde hat eigenes Gold gebracht, nur Teil davon
    // verwendet, Rest als Guthaben bei uns geparkt. Mirror von gold_payables
    // aber auf der Customer-Seite. Konvertierbar zu BHD-Credit oder einloesbar
    // in zukuenftigen Repair.
    `CREATE TABLE IF NOT EXISTS customer_gold_credits (
      id                   TEXT PRIMARY KEY,
      branch_id            TEXT NOT NULL,
      customer_id          TEXT NOT NULL REFERENCES customers(id),
      source_repair_id     TEXT REFERENCES repairs(id) ON DELETE SET NULL,
      weight_grams         REAL NOT NULL,
      karat                TEXT NOT NULL,
      fulfilled_grams      REAL NOT NULL DEFAULT 0,
      settlement_credit_id TEXT,
      status               TEXT NOT NULL DEFAULT 'OPEN',
      notes                TEXT,
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_customer_gold_credits_customer ON customer_gold_credits(customer_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_customer_gold_credits_source ON customer_gold_credits(source_repair_id)`,

    // Repair-Gold-Usage-History: der FACHVERLAUF eines Goldeinsatzes an einer Reparatur.
    //
    // Warum es sie braucht: `recordRepairGoldUsageInHouse` schreibt nur, wo etwas zu buchen IST —
    // Werkstattgold wird eine Gramm-Schuld, ein Kundenrest wird Guthaben oder Hausbestand. Ist der
    // Kundenrest 0 oder nimmt der Kunde ihn mit, bleibt nichts zurueck: „5 g gebracht, 5 g
    // verarbeitet" war danach nirgends mehr zu sehen. Diese Tabelle haelt genau diesen Vorgang
    // fest — sie ist KEINE Buchung: keine Schuld, kein Guthaben, kein Ledger, keine Wirkung auf
    // Bestand oder Bilanz. Was gebucht wird, steht weiterhin in `gold_payables`,
    // `customer_gold_credits` und `precious_metals`; von dort verweist die Zeile nur zurueck.
    `CREATE TABLE IF NOT EXISTS repair_gold_usage_history (
      id                TEXT PRIMARY KEY,
      branch_id         TEXT NOT NULL,
      repair_id         TEXT NOT NULL REFERENCES repairs(id) ON DELETE CASCADE,
      source            TEXT NOT NULL,
      supplier_id       TEXT REFERENCES suppliers(id),
      karat             TEXT NOT NULL,
      received_grams    REAL NOT NULL,
      used_grams        REAL,
      remainder_grams   REAL,
      leftover          TEXT,
      settlement_type   TEXT,
      shop_kept_grams   REAL NOT NULL DEFAULT 0,
      gold_payable_id   TEXT REFERENCES gold_payables(id) ON DELETE SET NULL,
      gold_credit_id    TEXT REFERENCES customer_gold_credits(id) ON DELETE SET NULL,
      recorded_at       TEXT NOT NULL,
      recorded_by       TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_repair_gold_usage_repair ON repair_gold_usage_history(repair_id, recorded_at)`,

    // Gold-Movements: universeller Audit-Trail fuer alle Gramm-Bewegungen
    // (analog ledger_entries fuer BHD). Schreibt sich automatisch bei jeder
    // Settle/Convert/Cross-Settle-Action.
    `CREATE TABLE IF NOT EXISTS gold_movements (
      id                TEXT PRIMARY KEY,
      branch_id         TEXT NOT NULL,
      moved_at          TEXT NOT NULL,
      direction         TEXT NOT NULL,
      weight_grams      REAL NOT NULL,
      karat             TEXT NOT NULL,
      source_bucket     TEXT,
      source_id         TEXT,
      target_bucket     TEXT,
      target_id         TEXT,
      related_repair_id TEXT,
      notes             TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gold_movements_moved_at ON gold_movements(moved_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_gold_movements_repair ON gold_movements(related_repair_id)`,

    // Customer-Credits (BHD) — Mirror von supplier_credits, fuer Faelle wo
    // wir Kunden Geld schulden (z.B. Gold-Credit-Conversion, Refund-Credit).
    // Plan repair-multi-supplier: convertCustomerCreditToMoney schreibt hier rein.
    `CREATE TABLE IF NOT EXISTS customer_credits (
      id              TEXT PRIMARY KEY,
      branch_id       TEXT NOT NULL,
      customer_id     TEXT NOT NULL,
      source_type     TEXT,
      source_id       TEXT,
      amount          REAL NOT NULL,
      used_amount     REAL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'OPEN',
      note            TEXT,
      created_at      TEXT NOT NULL,
      created_by      TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_customer_credits_customer ON customer_credits(customer_id, status)`,

    // Zahlungsmodell-Bundle Slice 2 — Einlöse-Verknüpfung: applyCreditToInvoice
    // konsumiert FIFO mehrere customer_credits-Rows in EINE 'credit'-Zahlung; ohne
    // Rück-Link könnte ein Reverse (deleteInvoice/cancel/deletePayment) nicht wissen,
    // welche Credits in welcher Höhe zurückzusetzen sind. Eine Row pro konsumiertem
    // Credit (payment_id + credit_id + exakter Anteil) macht den used_amount-Reverse
    // per-Row exakt und übersteht Interleaving. Rein additiv, sync-getrackt.
    `CREATE TABLE IF NOT EXISTS credit_applications (
      id              TEXT PRIMARY KEY,
      branch_id       TEXT NOT NULL,
      payment_id      TEXT NOT NULL,
      credit_id       TEXT NOT NULL,
      amount          REAL NOT NULL,
      created_at      TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_credit_applications_payment ON credit_applications(payment_id)`,
    `CREATE INDEX IF NOT EXISTS idx_credit_applications_credit ON credit_applications(credit_id)`,

    // REPAIR-PREVIEW-PARITY — hier stand bis v0.8.95 eine Umwandlung bei JEDEM Start: Werkstatt im Kopf ohne Zeile → neue
    // Arbeitszeile, ohne Protokoll und ohne Neuberechnung. Eine Altgebühr bleibt jetzt, wie sie ist (`repairCostParts`); eine
    // Zeile entsteht nur noch auf ausdrücklichen Klick („Turn into a work line"). Schon angelegte Zeilen bleiben unberührt.

    // v0.1.46 — Metal-Inflow Audit + Ledger-Linkage:
    // Optionaler supplier_id-FK auf precious_metals erlaubt der MetalCreate-Action
    // einen A/P-Eintrag fuer den Lieferanten zu erzeugen (statt nur Bestands-Add).
    `ALTER TABLE precious_metals ADD COLUMN supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL`,
    `ALTER TABLE precious_metals ADD COLUMN linked_expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_precious_metals_supplier ON precious_metals(supplier_id)`,

    // v0.2.1 — Custom Orders Merge:
    // Order-Type Discriminator: 'normal' (default) vs 'custom' (Goldsmith-Auftraege)
    `ALTER TABLE orders ADD COLUMN type TEXT NOT NULL DEFAULT 'normal'`,
    `ALTER TABLE orders ADD COLUMN custom_meta TEXT`,
    `ALTER TABLE orders ADD COLUMN goldsmith_supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL`,
    `ALTER TABLE orders ADD COLUMN labor_cost REAL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN extra_gold_value REAL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_orders_type ON orders(type)`,

    // order_lines erweitern (analog zu repair_lines): per-line supplier-cost.
    `ALTER TABLE order_lines ADD COLUMN supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL`,
    `ALTER TABLE order_lines ADD COLUMN cost_amount REAL DEFAULT 0`,
    `ALTER TABLE order_lines ADD COLUMN expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL`,
    `ALTER TABLE order_lines ADD COLUMN is_customer_facing INTEGER DEFAULT 1`,
    `CREATE INDEX IF NOT EXISTS idx_order_lines_supplier ON order_lines(supplier_id)`,
    `CREATE INDEX IF NOT EXISTS idx_order_lines_expense ON order_lines(expense_id)`,

    // Gold-Buckets source-agnostic: parallel sourceFK fuer Custom-Orders.
    // Konvention: exactly one of source_repair_id / source_order_id must be set.
    `ALTER TABLE gold_payables ADD COLUMN source_order_id TEXT REFERENCES orders(id) ON DELETE CASCADE`,
    `ALTER TABLE customer_gold_credits ADD COLUMN source_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_gold_payables_source_order ON gold_payables(source_order_id)`,
    `CREATE INDEX IF NOT EXISTS idx_customer_gold_credits_source_order ON customer_gold_credits(source_order_id)`,

    // gold_movements: optionaler Order-Link analog zum repair-Link.
    `ALTER TABLE gold_movements ADD COLUMN related_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_gold_movements_order ON gold_movements(related_order_id)`,

    // Material-Kind Parity fuer BEIDE Module: repair_lines + order_lines bekommen
    // strukturierte Material-Daten. material_kind ist Discriminator,
    // material_details ist JSON ({ct, qty, description, karat, supplierName}).
    `ALTER TABLE repair_lines ADD COLUMN material_kind TEXT`,
    `ALTER TABLE repair_lines ADD COLUMN material_details TEXT`,
    `ALTER TABLE order_lines ADD COLUMN material_kind TEXT`,
    `ALTER TABLE order_lines ADD COLUMN material_details TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_repair_lines_material_kind ON repair_lines(material_kind)`,
    `CREATE INDEX IF NOT EXISTS idx_order_lines_material_kind ON order_lines(material_kind)`,

    // v0.3.0 — Mixed Orders + Per-Line Fulfillment Status + Partial Invoicing:
    // order_lines bekommt einen eigenen Fulfillment-Status (PENDING/ARRIVED/
    // DELIVERED/CANCELLED) damit gemischte Orders mit verschiedenen Liefer-
    // Timelines per-Line getrackt werden koennen. invoice_id verlinkt eine
    // bereits invoicte Line (NULL = noch nicht invoiced) — ermoeglicht
    // partielles Invoicing (mehrere Invoices pro Order).
    `ALTER TABLE order_lines ADD COLUMN status TEXT DEFAULT 'PENDING'`,
    `ALTER TABLE order_lines ADD COLUMN invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_order_lines_status ON order_lines(status)`,
    `CREATE INDEX IF NOT EXISTS idx_order_lines_invoice ON order_lines(invoice_id)`,

    // v0.4.0 — Mobile-Capture Vorfilter: Purchase-Inbox. Die /mobile-Seite legt
    // im Modus "Purchase" nur ein Foto in diese Inbox (kein Produkt, keine
    // Purchase, kein Ledger). Am Desktop oeffnet ein Klick auf das Inbox-Foto
    // die New-Purchase-Seite mit dem Foto. status: pending | done | dismissed.
    `CREATE TABLE IF NOT EXISTS purchase_inbox (
      id         TEXT PRIMARY KEY,
      branch_id  TEXT NOT NULL,
      images     TEXT NOT NULL DEFAULT '[]',
      note       TEXT,
      status     TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_purchase_inbox_status ON purchase_inbox(status)`,

    // Back-to-Back Beschaffung: Order ↔ Purchase Verknuepfung.
    // source_order_id / source_order_line_id verknuepfen einen Lieferanten-Einkauf
    // mit der Kunden-Order, die ihn ausgeloest hat (ein Purchase kann order-
    // verknuepfte + reine Lager-Zeilen mischen). ordered_supplier_id haelt beim
    // "Beim Supplier bestellt"-Markieren den geplanten Supplier fest (Gruppierung).
    `ALTER TABLE purchases ADD COLUMN source_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL`,
    `ALTER TABLE purchase_lines ADD COLUMN source_order_line_id TEXT REFERENCES order_lines(id) ON DELETE SET NULL`,
    `ALTER TABLE order_lines ADD COLUMN ordered_supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_purchases_source_order ON purchases(source_order_id)`,
    `CREATE INDEX IF NOT EXISTS idx_purchase_lines_source_order_line ON purchase_lines(source_order_line_id)`,
    // v0.6.5 — Gold-Verbindlichkeit ↔ Order-Kostenzeile verknuepfen, damit die
    // Gramm-Schuld beim Loeschen der Kostenzeile automatisch mitentfernt wird.
    `ALTER TABLE gold_payables ADD COLUMN source_order_line_id TEXT REFERENCES order_lines(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_gold_payables_source_order_line ON gold_payables(source_order_line_id)`,
    // v0.6.7 — Custom-Order Produkt-Spec (Kategorie + Attribute + Brand/Name +
    // Foto + Condition + TaxScheme + Notes) als JSON. Convert in OrderDetail
    // deserialisiert sie und erzeugt das Produkt damit, statt nur Freitext.
    `ALTER TABLE orders ADD COLUMN custom_product_spec TEXT`,
    // v0.6.7 — Gold-Diamond Jewellery: 'New' zur Condition-Liste hinzufuegen
    // (frisch goldgeschmiedete Custom-Stuecke + Neueinkaeufe). Idempotent durch
    // NOT-LIKE-Guard — laeuft jeden Startup, matched aber nichts wenn schon drin.
    `UPDATE categories SET condition_options = '["New","Pre-Owned","Vintage"]'
       WHERE id = 'cat-gold-jewelry' AND condition_options NOT LIKE '%New%'`,
    // v0.7.10 — Cost+Split Consignment-Modus: shop's profit-share in % wenn
    // commissionType = 'cost_split'. NULL fuer andere Modi. Default 50 wird in
    // der UI/Store-Logik gesetzt, nicht als DB-Default (damit klar bleibt:
    // alte Consignments waren NIE cost_split).
    `ALTER TABLE consignments ADD COLUMN excess_split_pct INTEGER`,
    // v0.7.22 — Approval "Our Price + Split": settlement_model 'full' (default,
    // altes Verhalten) vs. 'split'; excess_split_pct = Shop-Anteil am Überschuss.
    `ALTER TABLE agent_transfers ADD COLUMN settlement_model TEXT DEFAULT 'full'`,
    `ALTER TABLE agent_transfers ADD COLUMN excess_split_pct INTEGER`,
    // v0.7.26 — Karten-Brand (normal/amex) je Invoice-Zahlung. Methode bleibt 'card';
    // nur die Gebuehren-Rate unterscheidet sich (normal 2,2% / amex 2,5%).
    `ALTER TABLE payments ADD COLUMN card_brand TEXT`,
    // v0.7.26 — Karten-Brand auf Order-Zahlungen (Deposit + Folgezahlungen).
    `ALTER TABLE order_payments ADD COLUMN card_brand TEXT`,
    // ── B1 (C1) — atomare Supplier-Credit-Operation auf dem Server: lokaler
    // Operation-/Revisions-/Cursor-State (geteilte, getestete SQL). Rein additiv,
    // idempotent (IF NOT EXISTS). Server-only-Tabellen bleiben am Server.
    ...B1_MIGRATION_SQL,
    // ── MOBILE-04B2A2 — durable cross-DB source binding for the mobile upload drain worker.
    // LOCAL, NEVER synced (legacy_local_non_sync). Written atomically with the product in the
    // create checkpoint; PK on (tenant, branch, uploadEventId) makes "this upload already has a
    // product" a durable, restart-surviving fact so a crash before Rust `ready` never doubles.
    `CREATE TABLE IF NOT EXISTS mobile_upload_receipts (
      tenant_id TEXT NOT NULL,
      branch_id TEXT NOT NULL,
      authenticated_user_id TEXT NOT NULL,
      upload_event_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      create_batch_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      canonical_product_metadata_hash TEXT NOT NULL,
      prepared_manifest_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, branch_id, authenticated_user_id, upload_event_id)
    )`,

    // ── CENTRAL-C3D FINAL — die Revision einer Rechnung ──────────────────────
    //
    // Der Zeitstempel taugt NICHT als Fassung. Gemessen: zwei aufeinanderfolgende
    // `new Date().toISOString()` sind in 200 von 200 Fällen identisch — sql.js schreibt im
    // Speicher, und zwei Vorgänge liegen mühelos in derselben Millisekunde. Ein optimistisches
    // Sperren darauf wäre eine Sicherung, die genau dann versagt, wenn es eng wird.
    //
    // Also eine echte Fassung: eine Ganzzahl, die bei JEDER Änderung an der Rechnungszeile um
    // eins steigt.
    `ALTER TABLE invoices ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    // Der Zähler gehört der DATENBANK, nicht einem Aufrufer. Ein Trigger kann nicht vergessen
    // werden — auch nicht von einem Schreibweg, den es heute noch nicht gibt —, und er läuft
    // zwangsläufig in derselben SQL-Transaktion wie die Änderung, die ihn auslöst. Damit können
    // Wirkung und Fassung nicht auseinanderfallen: was zurückgerollt wird, nimmt die Fassung mit.
    `DROP TRIGGER IF EXISTS trg_invoices_revision`,
    `CREATE TRIGGER trg_invoices_revision
       AFTER UPDATE ON invoices
       FOR EACH ROW
       -- Die Bedingung schützt vor dem eigenen Nachschlag: der UPDATE im Rumpf ändert die
       -- Fassung, und ohne sie könnte er sich (bei eingeschalteten rekursiven Triggern) selbst
       -- erneut auslösen. Sie erlaubt außerdem einen Schreibweg, der die Fassung ausdrücklich
       -- selbst setzt — heute gibt es keinen.
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE invoices SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,

    // ── CENTRAL-C3E — dieselbe Fassung fuer Auftrag und Kommission ────────────
    //
    // Beide bekommen einen Fern-Aenderungsweg, und beide hatten bisher GAR KEINE Absicherung
    // gegen das Ueberschreiben einer fremden Aenderung: `updateOrder` und `updateConsignment`
    // schreiben die genannten Spalten bedingungslos. Am Primary allein faellt das kaum auf — ein
    // Mensch, ein Bildschirm. Mit einem zweiten Rechner ist es der Regelfall.
    //
    // Es wird bewusst DERSELBE Vertrag genommen wie bei der Rechnung und kein zweiter erfunden:
    // eine Ganzzahl, von einem Trigger gefuehrt, streng steigend, unteilbar mit der Wirkung.
    // `updated_at` waere auch hier untauglich — zwei `toISOString()` im selben Millisekundenfenster
    // sind derselbe Wert, und genau im Rennen versagte die Sicherung.
    `ALTER TABLE orders ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_orders_revision`,
    `CREATE TRIGGER trg_orders_revision
       AFTER UPDATE ON orders
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE orders SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE consignments ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_consignments_revision`,
    `CREATE TRIGGER trg_consignments_revision
       AFTER UPDATE ON consignments
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE consignments SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,

    // ── CENTRAL-C3E FINAL — die Fassung eines Auftrags deckt auch seine Kinder ──
    //
    // Ein Auftrag ist nicht seine Kopfzeile. Seine Positionen und seine Zahlungen gehören dazu,
    // und beide werden aus VIER Modulen geschrieben (orderStore, orderPaymentStore, invoiceStore,
    // purchaseStore) — teils ohne die Kopfzeile überhaupt anzufassen: eine Position hinzufügen,
    // löschen, ihren Fulfillment-Status setzen, sie als berechnet markieren, ihre Kosten buchen.
    //
    // Für einen Fernauftrag ist das die gefährlichste Lücke, die es gibt: der Client liest den
    // Auftrag mit seinen Positionen, jemand am Primary ändert genau diese Positionen, und der
    // Client speichert danach seinen Kopf — mit einer Fassung, die noch stimmt, obwohl der
    // Vorgang darunter ein anderer geworden ist.
    //
    // Der Bump gehört deshalb NICHT in fünfzehn Aufrufer (die der sechzehnte vergisst), sondern an
    // EINE Stelle, die keiner umgehen kann: in die Datenbank. Ein Trigger läuft zwangsläufig in
    // derselben SQL-Transaktion wie die Änderung, die ihn auslöst — Wirkung und Fassung können
    // nicht auseinanderfallen, auch nicht bei einem Schreibweg, den es heute noch nicht gibt.
    //
    // Der Wächter des Kopf-Triggers (`WHEN NEW.revision = OLD.revision`) verhindert dabei den
    // Nachschlag: dieser Bump ändert die Fassung ausdrücklich, also feuert der Kopf-Trigger nicht
    // noch einmal. Zugesagt ist weiterhin „streng steigend", nicht „genau +1" — eine Umschreibung
    // aller Positionen bewegt sie mehrfach, und das ist ehrlicher als eine Zahl zu versprechen,
    // die die Domäne nicht einhält.
    `DROP TRIGGER IF EXISTS trg_order_lines_insert_order_revision`,
    `CREATE TRIGGER trg_order_lines_insert_order_revision
       AFTER INSERT ON order_lines
       FOR EACH ROW
       BEGIN
         UPDATE orders SET revision = revision + 1 WHERE id = NEW.order_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_order_lines_update_order_revision`,
    `CREATE TRIGGER trg_order_lines_update_order_revision
       AFTER UPDATE ON order_lines
       FOR EACH ROW
       BEGIN
         UPDATE orders SET revision = revision + 1 WHERE id = NEW.order_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_order_lines_delete_order_revision`,
    `CREATE TRIGGER trg_order_lines_delete_order_revision
       AFTER DELETE ON order_lines
       FOR EACH ROW
       BEGIN
         UPDATE orders SET revision = revision + 1 WHERE id = OLD.order_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_order_payments_insert_order_revision`,
    `CREATE TRIGGER trg_order_payments_insert_order_revision
       AFTER INSERT ON order_payments
       FOR EACH ROW
       BEGIN
         UPDATE orders SET revision = revision + 1 WHERE id = NEW.order_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_order_payments_update_order_revision`,
    `CREATE TRIGGER trg_order_payments_update_order_revision
       AFTER UPDATE ON order_payments
       FOR EACH ROW
       BEGIN
         UPDATE orders SET revision = revision + 1 WHERE id = NEW.order_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_order_payments_delete_order_revision`,
    `CREATE TRIGGER trg_order_payments_delete_order_revision
       AFTER DELETE ON order_payments
       FOR EACH ROW
       BEGIN
         UPDATE orders SET revision = revision + 1 WHERE id = OLD.order_id;
       END`,
    // Die Kommission braucht dasselbe NICHT, und das ist ein Befund, keine Auslassung: sie hat
    // keine Kindtabelle. Verkauf, Provision, Auszahlung und Rückgabe stehen alle in Spalten der
    // Zeile selbst (`consignment_payouts` existiert ausdrücklich nicht), und JEDER ihrer Schreiber
    // geht über `UPDATE consignments` — der Trigger oben trifft sie damit vollständig.

    // ── CENTRAL-C3F — die Fassung einer Reparatur und eines Agenten-Transfers ──
    //
    // Beide bekommen einen Fern-Änderungsweg, und beide hatten bisher GAR KEINE Absicherung:
    // `updateRepair` und `updateTransfer` schreiben ihre Spalten bedingungslos. Es wird derselbe
    // Vertrag genommen wie bei Rechnung, Auftrag und Kommission — eine Ganzzahl, vom Trigger
    // geführt, streng steigend, unteilbar mit der Wirkung. Kein Zeitstempel.
    `ALTER TABLE repairs ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_repairs_revision`,
    `CREATE TRIGGER trg_repairs_revision
       AFTER UPDATE ON repairs
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE repairs SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE agent_transfers ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_agent_transfers_revision`,
    `CREATE TRIGGER trg_agent_transfers_revision
       AFTER UPDATE ON agent_transfers
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE agent_transfers SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    // Und dieselbe Lehre wie beim Auftrag: eine Reparatur ist nicht ihre Kopfzeile. Ihre
    // Arbeitszeilen tragen die Kosten, und `addRepairLine`/`updateRepairLine`/`cancelRepairLine`
    // schreiben sie — die Neuberechnung der Summen fasst den Kopf zwar an, aber das ist eine
    // Eigenschaft der heutigen Aufrufer, kein Vertrag. Der Trigger macht es zu einem.
    `DROP TRIGGER IF EXISTS trg_repair_lines_insert_repairs_revision`,
    `CREATE TRIGGER trg_repair_lines_insert_repairs_revision
       AFTER INSERT ON repair_lines
       FOR EACH ROW
       BEGIN
         UPDATE repairs SET revision = revision + 1 WHERE id = NEW.repair_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_repair_lines_update_repairs_revision`,
    `CREATE TRIGGER trg_repair_lines_update_repairs_revision
       AFTER UPDATE ON repair_lines
       FOR EACH ROW
       BEGIN
         UPDATE repairs SET revision = revision + 1 WHERE id = NEW.repair_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_repair_lines_delete_repairs_revision`,
    `CREATE TRIGGER trg_repair_lines_delete_repairs_revision
       AFTER DELETE ON repair_lines
       FOR EACH ROW
       BEGIN
         UPDATE repairs SET revision = revision + 1 WHERE id = OLD.repair_id;
       END`,
    // Der Agenten-Transfer hat genau eine Kindtabelle: die Abrechnungszahlungen. Sie sind Geld,
    // das an ihm hängt — wer eine sieht, sieht einen anderen Vorgang als vorher.
    `DROP TRIGGER IF EXISTS trg_agent_settlement_payments_insert_agent_transfers_revision`,
    `CREATE TRIGGER trg_agent_settlement_payments_insert_agent_transfers_revision
       AFTER INSERT ON agent_settlement_payments
       FOR EACH ROW
       BEGIN
         UPDATE agent_transfers SET revision = revision + 1 WHERE id = NEW.transfer_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_agent_settlement_payments_update_agent_transfers_revision`,
    `CREATE TRIGGER trg_agent_settlement_payments_update_agent_transfers_revision
       AFTER UPDATE ON agent_settlement_payments
       FOR EACH ROW
       BEGIN
         UPDATE agent_transfers SET revision = revision + 1 WHERE id = NEW.transfer_id;
       END`,
    // ── CENTRAL-C3H — die Fassung einer Rueckgabe, und was sie an der Rechnung aendert ──
    //
    // Die Rueckgabe-Kette hat VIER Stufen (anlegen, genehmigen, erstatten, Auszahlung buchen),
    // und jede davon aendert Geld. Bisher gab es fuer sie gar keine Fassung: am Primary sass ein
    // Mensch vor einem Bildschirm, mit einem zweiten Rechner ist die gleichzeitige Bearbeitung
    // der Regelfall.
    //
    // Es wird derselbe Vertrag genommen wie bei Rechnung, Auftrag, Kommission, Reparatur und
    // Transfer: eine Ganzzahl, vom Trigger gefuehrt, streng steigend, unteilbar mit der Wirkung.
    `ALTER TABLE sales_returns ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_sales_returns_revision`,
    `CREATE TRIGGER trg_sales_returns_revision
       AFTER UPDATE ON sales_returns
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE sales_returns SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    // Eine Rueckgabe ist nicht ihre Kopfzeile: ihre Zeilen tragen die Mengen, und ihre
    // Gutschrift ist die Steuerurkunde. Wer eine der beiden sieht, sieht einen anderen Vorgang.
    `DROP TRIGGER IF EXISTS trg_sales_return_lines_insert_returns_revision`,
    `CREATE TRIGGER trg_sales_return_lines_insert_returns_revision
       AFTER INSERT ON sales_return_lines
       FOR EACH ROW
       BEGIN
         UPDATE sales_returns SET revision = revision + 1 WHERE id = NEW.return_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_sales_return_lines_update_returns_revision`,
    `CREATE TRIGGER trg_sales_return_lines_update_returns_revision
       AFTER UPDATE ON sales_return_lines
       FOR EACH ROW
       BEGIN
         UPDATE sales_returns SET revision = revision + 1 WHERE id = NEW.return_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_sales_return_lines_delete_returns_revision`,
    `CREATE TRIGGER trg_sales_return_lines_delete_returns_revision
       AFTER DELETE ON sales_return_lines
       FOR EACH ROW
       BEGIN
         UPDATE sales_returns SET revision = revision + 1 WHERE id = OLD.return_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_credit_notes_insert_returns_revision`,
    `CREATE TRIGGER trg_credit_notes_insert_returns_revision
       AFTER INSERT ON credit_notes
       FOR EACH ROW
       WHEN NEW.sales_return_id IS NOT NULL
       BEGIN
         UPDATE sales_returns SET revision = revision + 1 WHERE id = NEW.sales_return_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_credit_notes_update_returns_revision`,
    `CREATE TRIGGER trg_credit_notes_update_returns_revision
       AFTER UPDATE ON credit_notes
       FOR EACH ROW
       WHEN NEW.sales_return_id IS NOT NULL
       BEGIN
         UPDATE sales_returns SET revision = revision + 1 WHERE id = NEW.sales_return_id;
       END`,

    // Und die andere Richtung, die genau so wichtig ist: eine RUECKGABE aendert die RECHNUNG.
    //
    // Der Client liest eine Rechnung mit ihren Zeilen und der Menge, die noch zurueckgegeben
    // werden darf. Legt in diesem Moment jemand am Primary eine Rueckgabe auf dieselbe Zeile an,
    // ist die verbleibende Menge eine andere — die Kopfzeile der Rechnung wurde dabei aber nicht
    // zwingend angefasst. Ohne diesen Trigger truege der Client eine Fassung, die noch "stimmt",
    // waehrend der Vorgang darunter ein anderer geworden ist. Genau daran haengt die
    // Ueberrueckgabe-Nebenlaeufigkeit aus §1.
    `DROP TRIGGER IF EXISTS trg_sales_returns_insert_invoice_revision`,
    `CREATE TRIGGER trg_sales_returns_insert_invoice_revision
       AFTER INSERT ON sales_returns
       FOR EACH ROW
       BEGIN
         UPDATE invoices SET revision = revision + 1 WHERE id = NEW.invoice_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_sales_returns_update_invoice_revision`,
    `CREATE TRIGGER trg_sales_returns_update_invoice_revision
       AFTER UPDATE ON sales_returns
       FOR EACH ROW
       BEGIN
         UPDATE invoices SET revision = revision + 1 WHERE id = NEW.invoice_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_credit_notes_insert_invoice_revision`,
    `CREATE TRIGGER trg_credit_notes_insert_invoice_revision
       AFTER INSERT ON credit_notes
       FOR EACH ROW
       BEGIN
         UPDATE invoices SET revision = revision + 1 WHERE id = NEW.invoice_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_agent_settlement_payments_delete_agent_transfers_revision`,
    `CREATE TRIGGER trg_agent_settlement_payments_delete_agent_transfers_revision
       AFTER DELETE ON agent_settlement_payments
       FOR EACH ROW
       BEGIN
         UPDATE agent_transfers SET revision = revision + 1 WHERE id = OLD.transfer_id;
       END`,

    // ── CENTRAL-UI-PARITY R6D — die Fassung für die änderbaren Geld- und Goldzustände ──────
    //
    // Darlehen, Ausgaben, Ausgabenvorlagen, Einkäufe, Gold-Verbindlichkeiten, Kundengold und
    // Edelmetall bekommen einen zweiten Rechner, der sie ändern, bezahlen oder abrechnen kann.
    // Derselbe Vertrag wie bei Rechnung und Auftrag (C3D/C3E): eine Ganzzahl, vom Trigger geführt,
    // unteilbar mit der Wirkung. Jeder Zahlungs- und Abrechnungsweg schreibt die Kopfzeile ohnehin
    // mit (Status, Rest, erfüllte Gramm) — der Kopf-Trigger genügt deshalb.
    `ALTER TABLE debts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_debts_revision`,
    `CREATE TRIGGER trg_debts_revision
       AFTER UPDATE ON debts
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE debts SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE expenses ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_expenses_revision`,
    `CREATE TRIGGER trg_expenses_revision
       AFTER UPDATE ON expenses
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE expenses SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE recurring_expense_templates ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_recurring_expense_templates_revision`,
    `CREATE TRIGGER trg_recurring_expense_templates_revision
       AFTER UPDATE ON recurring_expense_templates
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE recurring_expense_templates SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE purchases ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_purchases_revision`,
    `CREATE TRIGGER trg_purchases_revision
       AFTER UPDATE ON purchases
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE purchases SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE gold_payables ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_gold_payables_revision`,
    `CREATE TRIGGER trg_gold_payables_revision
       AFTER UPDATE ON gold_payables
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE gold_payables SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE customer_gold_credits ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_customer_gold_credits_revision`,
    `CREATE TRIGGER trg_customer_gold_credits_revision
       AFTER UPDATE ON customer_gold_credits
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE customer_gold_credits SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE precious_metals ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_precious_metals_revision`,
    `CREATE TRIGGER trg_precious_metals_revision
       AFTER UPDATE ON precious_metals
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE precious_metals SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    // CENTRAL-UI-PARITY R6E — das Angebot bekommt eine echte Fassung. Kopf und Positionen sind EIN
    // bearbeitbarer Zustand: zwei Rechner, die dasselbe Angebot speichern, dürfen einander nicht
    // still überschreiben. Die alte Spalte `version` wurde nie gepflegt und bleibt unberührt.
    `ALTER TABLE offers ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_offers_revision`,
    `CREATE TRIGGER trg_offers_revision
       AFTER UPDATE ON offers
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE offers SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    // Eine Position ändert das Angebot — dieselbe Regel wie `order_lines` → `orders`.
    `DROP TRIGGER IF EXISTS trg_offer_lines_insert_offer_revision`,
    `CREATE TRIGGER trg_offer_lines_insert_offer_revision
       AFTER INSERT ON offer_lines
       FOR EACH ROW
       BEGIN
         UPDATE offers SET revision = revision + 1 WHERE id = NEW.offer_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_offer_lines_update_offer_revision`,
    `CREATE TRIGGER trg_offer_lines_update_offer_revision
       AFTER UPDATE ON offer_lines
       FOR EACH ROW
       BEGIN
         UPDATE offers SET revision = revision + 1 WHERE id = NEW.offer_id;
       END`,
    `DROP TRIGGER IF EXISTS trg_offer_lines_delete_offer_revision`,
    `CREATE TRIGGER trg_offer_lines_delete_offer_revision
       AFTER DELETE ON offer_lines
       FOR EACH ROW
       BEGIN
         UPDATE offers SET revision = revision + 1 WHERE id = OLD.offer_id;
       END`,
    // CENTRAL-UI-PARITY R6E — eine ausgestellte Gutschrift wird storniert, nicht mehr geloescht.
    // Sie ist eine Steuerurkunde mit eigener Nummer: nach "Cancel Return" bleibt sie mit Nummer,
    // Betraegen und Verweisen stehen, traegt aber eindeutig ihren Storno (Status, wann, wer, warum).
    // Das Vokabular ist das des Hauses (invoices/expenses/purchases/stock_lots: CANCELLED).
    // Bestehende Zeilen werden ISSUED — genau das, was sie heute sind. Die Stornobuchung im
    // Hauptbuch bleibt die finanzielle Wahrheit; jeder Leser der Summen filtert CANCELLED aus.
    `ALTER TABLE credit_notes ADD COLUMN status TEXT NOT NULL DEFAULT 'ISSUED'`,
    `ALTER TABLE credit_notes ADD COLUMN cancelled_at TEXT`,
    `ALTER TABLE credit_notes ADD COLUMN cancelled_by TEXT`,
    `ALTER TABLE credit_notes ADD COLUMN cancel_reason TEXT`,
    // CENTRAL-UI-PARITY R6F — Aufgaben und Dokumente werden von zwei Rechnern geändert (Aufgabe bearbeiten/
    // erledigen, Texterkennung eines Dokuments). Eine echte Fassung verhindert, dass ein alter Stand einen
    // neueren still überschreibt. Die alte Spalte `version` wurde nie gepflegt und bleibt unberührt.
    `ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_tasks_revision`,
    `CREATE TRIGGER trg_tasks_revision
       AFTER UPDATE ON tasks
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE tasks SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE documents ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_documents_revision`,
    `CREATE TRIGGER trg_documents_revision
       AFTER UPDATE ON documents
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE documents SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    // POST-PARITY R7A (PP-11) — die Notiz der Aufgabenmaske bekommt ihre Spalte. Vorher zeigte die Maske
    // „NOTES", verwarf den Text aber still. Additiv; der Fassungs-Trigger zählt eine Notizänderung mit.
    `ALTER TABLE tasks ADD COLUMN notes TEXT`,

    // ── MEDIA-SCRAP — eine Zeile, die ein Ändern übersteht ────────────────────
    //
    // Die Positionen eines Altgold-Geschäfts werden bei JEDEM Speichern gelöscht und neu
    // eingefügt (`updateScrapTradeInHouse`), mit frischen `id`s. Für die Buchhaltung ist das
    // gleichgültig — sie rechnet mit Summen —, für ein Foto ist es fatal: es hinge an einer
    // Kennung, die der nächste Klick auf „Save" wegwirft, oder schlimmer an der Position im
    // Formular, und dann läge nach dem Löschen der ersten Zeile das Foto der zweiten bei der
    // dritten.
    //
    // Also eine Kennung, die dem MENSCHLICHEN Gegenstand gehört, nicht der Datenbankzeile:
    // `line_key` entsteht einmal und reist durch jedes Ändern. Bestehende Zeilen bekommen ihre
    // heutige `id` als Schlüssel — sie ist genau so eindeutig und war bisher schon da.
    //
    // `branch_id` kommt dazu, weil eine Verknüpfung im Medienkern immer in einer Filiale hängt;
    // sie wird aus dem Geschäft übernommen und ändert an der Buchung nichts.
    `ALTER TABLE scrap_trade_lines ADD COLUMN line_key TEXT`,
    `ALTER TABLE scrap_trade_lines ADD COLUMN branch_id TEXT`,
    `UPDATE scrap_trade_lines SET line_key = id WHERE line_key IS NULL OR line_key = ''`,
    `UPDATE scrap_trade_lines SET branch_id = (SELECT t.branch_id FROM scrap_trades t WHERE t.id = scrap_trade_id)
       WHERE branch_id IS NULL OR branch_id = ''`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_scrap_line_key ON scrap_trade_lines(line_key)`,

    // ── MEDIA-IDENTITY §9 — die Fassung eines Kunden und eines Lieferanten ────
    //
    // Beide hatten bisher KEINE. Am Primary allein fiel das kaum auf; mit einem zweiten Rechner
    // und einem Ausweisfoto ist es der gefährliche Fall: zwei Menschen öffnen denselben Kunden,
    // einer tauscht das Ausweisdokument, der andere speichert seinen alten Stand darüber — und das
    // ausgetauschte Dokument wäre still wieder das alte. Es wird DERSELBE Vertrag genommen wie bei
    // Rechnung, Auftrag, Reparatur und Dokument: eine Ganzzahl, vom Trigger geführt, streng
    // steigend, unteilbar mit der Wirkung. Die nie gepflegte Spalte `version` bleibt unberührt.
    `ALTER TABLE customers ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_customers_revision`,
    `CREATE TRIGGER trg_customers_revision
       AFTER UPDATE ON customers
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE customers SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,
    `ALTER TABLE suppliers ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`,
    `DROP TRIGGER IF EXISTS trg_suppliers_revision`,
    `CREATE TRIGGER trg_suppliers_revision
       AFTER UPDATE ON suppliers
       FOR EACH ROW
       WHEN NEW.revision = OLD.revision
       BEGIN
         UPDATE suppliers SET revision = OLD.revision + 1 WHERE id = NEW.id;
       END`,

    // ── STOCK-LOT-INTEGRITY — der Bestandsnachweis je Verbrauch ────────────────
    //
    // `invoice_lines.stock_taken`: so viele Stück hat DIESE Zeile beim Verkauf aus dem Bestand
    // genommen (aus ihrem Los oder, ohne Los, aus `products.quantity`); 0 = nichts (Dienstleistung,
    // oder der Agentenverkauf hielt das Stück schon). NULL = Zeile von vor diesem Vertrag.
    // `agent_transfers.stock_lot_id` / `stock_taken`: was der Agentenverkauf verbraucht hat.
    // `production_inputs.lot_consumption`: JSON des exakten Verbrauchs je Eingang (Los + Menge bzw.
    // Menge ohne Los). NULL = Produktion von vor diesem Vertrag → Löschen gesperrt.
    `ALTER TABLE invoice_lines ADD COLUMN stock_taken REAL`,
    `ALTER TABLE agent_transfers ADD COLUMN stock_lot_id TEXT`,
    `ALTER TABLE agent_transfers ADD COLUMN stock_taken REAL`,
    `ALTER TABLE production_inputs ADD COLUMN lot_consumption TEXT`,
    // Übergang: Merker für Rechnungszeilen ohne Los von VOR dem Vertrag (pending/deducted/released).
    `ALTER TABLE invoice_lines ADD COLUMN legacy_stock TEXT`,

    // ── INVOICE-NUMBER-FREEZE — die Endnummer wird genau einmal vergeben ─────────
    // Gesetzt, sobald die Rechnung ihre Endnummer (INV/SINV/RINV/SRINV) bekommen hat. Danach
    // bleiben Nummer und Sonder-Kennzeichen, auch wenn der Status zurückfällt. NULL = vorläufig.
    `ALTER TABLE invoices ADD COLUMN number_finalized_at TEXT`,

    // ── FINAL-INVOICE-DATE — das Datum der Endrechnung, einmal festgehalten ─────────────────
    // Gesetzt im selben Schritt wie `number_finalized_at`: der Tag, an dem die Rechnung erstmals voll
    // bezahlt war (tatsächliches Zahlungsdatum `received_at`, dieselbe Regel wie der NBR-Export). Danach
    // fest — spätere Zahlungen, Korrekturen oder Rückfälle ändern es nicht. NULL = vorläufig, oder eine
    // Endrechnung von vor diesem Vertrag (wird NICHT nachträglich befüllt; Anzeige wie NBR).
    `ALTER TABLE invoices ADD COLUMN final_issued_at TEXT`,

    // ── VAT-PERIOD-LOCK — ein Quartal ausdrücklich als „VAT eingereicht" markieren ────────────
    // Eine Zeile je Filiale und Quartal (Kalenderquartal der NBR-Monate). `snapshot_json` hält die
    // zum Einreichungszeitpunkt gemeldeten Daten (je Rechnung: Monat, Nummer, Kunde, Zeilenbeträge).
    // Wie `tax_payments` nicht im Abgleichsvertrag: der Primary ist die Quelle, PC2 liest dort.
    `CREATE TABLE IF NOT EXISTS vat_filings (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      year INTEGER NOT NULL,
      quarter INTEGER NOT NULL,
      filed_at TEXT NOT NULL,
      filed_by TEXT,
      note TEXT,
      invoice_count INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (branch_id, year, quarter)
    )`,

    // ── PARTNER-ITEMS — gemeinsamer Einkauf: Beteiligung je Einkaufszeile ─────────────────────
    // Je Beteiligtem eine Zeile: LATAIF selbst (party 'HOUSE', partner_id NULL) und jeder Partner.
    // share_bp = Eigentums- und Gewinnanteil in Basispunkten (Summe je Zeile genau 10000);
    // cost_share = vereinbarter Kostenanteil in BHD (aus line_total, Rest-Fils bei LATAIF). Getrennt
    // davon die tatsaechlichen Zahlungen in item_partner_movements. Wie vat_filings nicht im
    // Abgleichsvertrag: der Primary ist die Quelle, PC2 liest dort.
    `CREATE TABLE IF NOT EXISTS item_participations (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      purchase_id TEXT NOT NULL,
      purchase_line_id TEXT NOT NULL,
      product_id TEXT,
      party TEXT NOT NULL CHECK (party IN ('HOUSE','PARTNER')),
      partner_id TEXT,
      share_bp INTEGER NOT NULL CHECK (share_bp >= 0 AND share_bp <= 10000),
      cost_share REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL DEFAULT 0,
      quantity REAL NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      created_by TEXT,
      CHECK ((party = 'HOUSE' AND partner_id IS NULL) OR (party = 'PARTNER' AND partner_id IS NOT NULL))
    )`,
    // Beteiligungsabschnitte (Epochen): eine Übernahme durch LATAIF oder ein Partnerwechsel beendet den
    // Abschnitt (ended_at) und beginnt ggf. einen neuen — für die dann noch unverkauften Stücke, zum
    // aktuellen Lager-Einstand (unit_cost). Verkäufe gehören über die Zeilennummer der Rechnungszeile
    // (invoice_lines.rowid) zu genau einem Abschnitt: from_il_rowid < rowid ≤ to_il_rowid.
    `ALTER TABLE item_participations ADD COLUMN epoch_id TEXT`,
    `ALTER TABLE item_participations ADD COLUMN from_il_rowid INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE item_participations ADD COLUMN to_il_rowid INTEGER`,
    `ALTER TABLE item_participations ADD COLUMN ended_at TEXT`,
    `ALTER TABLE item_participations ADD COLUMN ended_reason TEXT`,
    `ALTER TABLE item_participations ADD COLUMN unit_cost REAL`,
    `DROP INDEX IF EXISTS uq_item_participations_party`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_item_participations_epoch_party ON item_participations(purchase_line_id, COALESCE(epoch_id, purchase_line_id), COALESCE(partner_id, 'HOUSE'))`,
    `CREATE INDEX IF NOT EXISTS idx_item_participations_partner ON item_participations(partner_id)`,
    `CREATE INDEX IF NOT EXISTS idx_item_participations_purchase ON item_participations(purchase_id)`,
    // Geld zwischen Firma und Partner zu genau einer beteiligten Einkaufszeile: CONTRIBUTION (Partner
    // → Firma, auch Rueckzahlung), PAYOUT (Firma → Partner), PROFIT_SHARE (Gewinn-/Verlustanteil eines
    // abgerechneten Verkaufs, vorzeichenbehaftet, basis_json = Grundlage), PROFIT_CORRECTION
    // (Nachabrechnung nach Retoure/Storno/Aenderung: nur die Differenz, neue Grundlage), OFFSET
    // (Verrechnung zwischen zwei Artikeln desselben Partners, ohne Geld, paarweise), SUPPLIER_RETURN
    // (Anteil an Gewinn/Verlust einer Rückgabe an den Lieferanten), TAKEOVER (Stücke verlassen den
    // Abschnitt zum aktuellen Einstand: Übernahme durch LATAIF oder Partnerwechsel). group_id haelt
    // zusammen, was EINE Handlung war. Storno setzt cancelled_at und bucht gegen; die Zeile bleibt als
    // Verlauf. Ein Verkauf wird je Partner hoechstens EINMAL erstabgerechnet.
    `CREATE TABLE IF NOT EXISTS item_partner_movements (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      purchase_id TEXT NOT NULL,
      purchase_line_id TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('CONTRIBUTION','PAYOUT','PROFIT_SHARE','PROFIT_CORRECTION','OFFSET','SUPPLIER_RETURN','TAKEOVER')),
      amount REAL NOT NULL,
      method TEXT,
      occurred_at TEXT NOT NULL,
      invoice_id TEXT,
      invoice_line_id TEXT,
      basis_json TEXT,
      group_id TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      cancelled_at TEXT,
      cancelled_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_item_partner_movements_line ON item_partner_movements(purchase_line_id)`,
    `CREATE INDEX IF NOT EXISTS idx_item_partner_movements_partner ON item_partner_movements(partner_id)`,
    `CREATE INDEX IF NOT EXISTS idx_item_partner_movements_invoice_line ON item_partner_movements(invoice_line_id)`,
    // Abschnitt und Lieferantenrückgabe einer Partnerbuchung (SUPPLIER_RETURN, TAKEOVER, Abrechnungen).
    `ALTER TABLE item_partner_movements ADD COLUMN epoch_id TEXT`,
    `ALTER TABLE item_partner_movements ADD COLUMN purchase_return_id TEXT`,
    // ORDER-DATE — das Datum des Auftrags (JJJJ-MM-TT), in der Maske wählbar. Leer bei alten Aufträgen:
    // dort gilt weiter der Tag der Erfassung (`created_at`).
    `ALTER TABLE orders ADD COLUMN order_date TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_item_partner_profit_share ON item_partner_movements(invoice_line_id, partner_id)
       WHERE kind = 'PROFIT_SHARE' AND cancelled_at IS NULL`,

    // ── BULK METAL V1 (docs/bulk-metal-v1-spec.md, Kapitel 2) ───────────────────
    // Bulk-Lots sind stock_lots mit unit = 'mg': Bestand in ganzen Milligramm, Wert in ganzen Fils;
    // qty_total = qty_remaining = unit_cost = 0, damit jeder Stückpfad sie als leer sieht.
    `ALTER TABLE stock_lots ADD COLUMN unit TEXT NOT NULL DEFAULT 'pcs'`,
    `ALTER TABLE stock_lots ADD COLUMN lot_no TEXT`,
    `ALTER TABLE stock_lots ADD COLUMN metal_type TEXT`,
    `ALTER TABLE stock_lots ADD COLUMN fineness TEXT`,
    `ALTER TABLE stock_lots ADD COLUMN original_weight_mg INTEGER`,
    `ALTER TABLE stock_lots ADD COLUMN remaining_weight_mg INTEGER`,
    `ALTER TABLE stock_lots ADD COLUMN original_value_fils INTEGER`,
    `ALTER TABLE stock_lots ADD COLUMN remaining_value_fils INTEGER`,
    `ALTER TABLE stock_lots ADD COLUMN sale_tax_scheme TEXT`,
    `ALTER TABLE stock_lots ADD COLUMN composition_json TEXT`,
    `ALTER TABLE stock_lots ADD COLUMN closed_at TEXT`,
    `ALTER TABLE stock_lots ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE stock_lots ADD COLUMN updated_at TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_lots_lot_no ON stock_lots(branch_id, lot_no) WHERE lot_no IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_stock_lots_unit_status ON stock_lots(unit, status)`,
    `CREATE TRIGGER IF NOT EXISTS trg_stock_lots_revision AFTER UPDATE ON stock_lots
       WHEN NEW.revision = OLD.revision AND NEW.unit = 'mg'
       BEGIN UPDATE stock_lots SET revision = OLD.revision + 1 WHERE id = NEW.id; END`,
    // Die Bulk-Rechnungszeile bleibt Menge 1; Gewicht, zugeteilter COGS und Typ stehen daneben.
    `ALTER TABLE invoice_lines ADD COLUMN bulk_weight_mg INTEGER`,
    `ALTER TABLE invoice_lines ADD COLUMN bulk_cogs_fils INTEGER`,
    `ALTER TABLE invoice_lines ADD COLUMN bulk_type TEXT`,
    `ALTER TABLE invoice_lines ADD COLUMN bulk_metal TEXT`,
    `ALTER TABLE invoice_lines ADD COLUMN bulk_fineness TEXT`,
    // Jede Änderung an einem Bulk-Lot ist genau eine Bewegung (Audit, Idempotenz, Invarianten).
    `CREATE TABLE IF NOT EXISTS bulk_lot_movements (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      lot_id TEXT NOT NULL REFERENCES stock_lots(id),
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('PURCHASE','WEIGHT_CORRECTION','PURCHASE_CANCEL','SALE','SALE_REVERSAL','RETURN','RETURN_CANCEL','WRITE_OFF','CLOSE','ADJUSTMENT_REVERSAL')),
      weight_mg INTEGER NOT NULL,
      value_fils INTEGER NOT NULL,
      weight_after_mg INTEGER NOT NULL CHECK (weight_after_mg >= 0),
      value_after_fils INTEGER NOT NULL CHECK (value_after_fils >= 0),
      source_module TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_line_id TEXT,
      action_id TEXT,
      payload_hash TEXT,
      result_json TEXT,
      reverses_movement_id TEXT REFERENCES bulk_lot_movements(id),
      bulk_type TEXT,
      reason TEXT,
      business_date TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_bulk_mov_seq ON bulk_lot_movements(lot_id, seq)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_bulk_mov_source ON bulk_lot_movements(kind, source_id, IFNULL(source_line_id, ''))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_bulk_mov_action ON bulk_lot_movements(branch_id, action_id) WHERE action_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_bulk_mov_reverses ON bulk_lot_movements(reverses_movement_id) WHERE reverses_movement_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_bulk_mov_lot ON bulk_lot_movements(lot_id, created_at)`,
    // Eigener Zähler für BM-0001 … je Filiale (nicht sku_sequences — dessen Kollisionsprüfung gilt products.sku).
    `CREATE TABLE IF NOT EXISTS bulk_lot_sequences (
      branch_id TEXT PRIMARY KEY,
      next_number INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    // KEEP_AS_OWN — was eine Rücknahme exakt braucht, beim Anlegen der Retoure je Zeile festgehalten:
    // Quelle, Einkaufspreis und Status des Artikels VOR dem Keep, die überschriebenen Kommissionen mit
    // ihrem Status und das neu angelegte Los. Ohne diese Werte ist ein Keep nicht umkehrbar (Altbestand).
    `ALTER TABLE sales_return_lines ADD COLUMN keep_snapshot_at TEXT`,
    `ALTER TABLE sales_return_lines ADD COLUMN keep_prev_source_type TEXT`,
    `ALTER TABLE sales_return_lines ADD COLUMN keep_prev_purchase_price REAL`,
    `ALTER TABLE sales_return_lines ADD COLUMN keep_prev_stock_status TEXT`,
    `ALTER TABLE sales_return_lines ADD COLUMN keep_prev_consignments TEXT`,
    `ALTER TABLE sales_return_lines ADD COLUMN keep_lot_id TEXT`,
    // CONSIGNMENT-INTEGRITY — „Return to Owner“: GENAU die Kommission dieses Verkaufs und ihr Status VOR der Rückgabe,
    // beim Anlegen der Retoure je Zeile festgehalten. Die Kennung ist zugleich die strukturierte Herkunft („diese
    // Retoure gehört zur Kommission X“) — ohne sie ist eine Rückgabe an den Einlieferer nicht exakt umkehrbar (Altbestand).
    `ALTER TABLE sales_return_lines ADD COLUMN rto_snapshot_at TEXT`,
    `ALTER TABLE sales_return_lines ADD COLUMN rto_consignment_id TEXT`,
    `ALTER TABLE sales_return_lines ADD COLUMN rto_prev_status TEXT`,
    // STOCK-ADJUSTMENT Phase 1 — der Korrekturbeleg eines Bestandsabgangs (ein Artikel je Beleg): Menge und Status
    // vorher/nachher, die entnommenen Lose (lots_json) mit ihrem Stand davor, der gebuchte Wert und die Buchungslage
    // (BOOKED = Bestandsverlust gebucht; ACCOUNTING_RECONCILIATION_PENDING = Artikel ohne Lagerbuchung, nur Menge).
    // Synchronisiert (insert/update — ein Storno ändert die Zeile, gelöscht wird nie).
    // OLD STOCK — Richtung RECEIPT: zusätzlich erfasster Altbestand („Add Old Stock"), nur Menge, immer
    // ACCOUNTING_RECONCILIATION_PENDING, historischer Einstand je Stück in purchase_price_hint. Ältere Tabellen mit
    // der Regel „nur ISSUE" baut `stock-adjustment-schema.ts` einmal um.
    // INITIAL QTY — Richtung CORRECTION: die erste Mengeneingabe eines unberührten Artikels berichtigt („Correct initial qty"),
    // keine Bewegung, keine Buchung; Tabellen mit der Regel ISSUE/RECEIPT baut dieselbe Datei einmal um.
    `CREATE TABLE IF NOT EXISTS stock_adjustments (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      adjustment_number TEXT NOT NULL,
      product_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('ISSUE','RECEIPT','CORRECTION')),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      qty_before REAL NOT NULL,
      qty_after REAL NOT NULL,
      status_before TEXT,
      status_after TEXT,
      accounting TEXT NOT NULL CHECK (accounting IN ('BOOKED','ACCOUNTING_RECONCILIATION_PENDING')),
      value_booked REAL NOT NULL DEFAULT 0,
      purchase_price_hint REAL,
      lots_json TEXT NOT NULL DEFAULT '[]',
      reason_category TEXT NOT NULL,
      reason TEXT NOT NULL,
      business_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','CANCELLED')),
      action_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL,
      cancelled_at TEXT,
      cancelled_by TEXT,
      cancel_reason TEXT,
      revision INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_adjustments_action ON stock_adjustments(branch_id, action_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_adjustments_number ON stock_adjustments(branch_id, adjustment_number)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_adjustments_product ON stock_adjustments(product_id)`,
    // OPENING BALANCES S1 — die Eröffnungsposten von Kunden und Lieferanten zum Stichtag 15.10.2026 (OB-…): alte offene
    // Rechnung (DOCUMENT, mit Referenz) oder zusammengefasster Restbetrag (REMAINDER, höchstens einer je Partei und Art),
    // Forderung/Verbindlichkeit oder Vorauszahlung. accounting bleibt PENDING, bis der Buchhalter Gegenkonto, Datum und
    // VAT bestätigt: keine Buchung, nicht bezahlbar. Synchronisiert (insert/update — ein Storno ändert die Zeile, gelöscht
    // wird nie). Die Teilindizes verhindern doppelte Referenzen und einen zweiten Restbetrag derselben Art.
    `CREATE TABLE IF NOT EXISTS opening_balance_items (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      item_number TEXT NOT NULL,
      party_type TEXT NOT NULL CHECK (party_type IN ('CUSTOMER','SUPPLIER')),
      party_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('CUSTOMER_RECEIVABLE','CUSTOMER_ADVANCE','SUPPLIER_PAYABLE','SUPPLIER_ADVANCE')),
      scope TEXT NOT NULL CHECK (scope IN ('DOCUMENT','REMAINDER')),
      reference TEXT,
      reference_key TEXT,
      document_date TEXT,
      due_date TEXT,
      amount REAL NOT NULL CHECK (amount > 0),
      cutoff_date TEXT NOT NULL,
      prior_vat TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (prior_vat IN ('DECLARED_BEFORE','OUTSIDE_VAT','UNKNOWN')),
      note TEXT,
      status TEXT NOT NULL DEFAULT 'RECORDED' CHECK (status IN ('RECORDED','CANCELLED')),
      accounting TEXT NOT NULL DEFAULT 'PENDING' CHECK (accounting IN ('PENDING','POSTED')),
      action_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT,
      cancelled_at TEXT,
      cancelled_by TEXT,
      cancel_reason TEXT,
      revision INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_items_action ON opening_balance_items(branch_id, action_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_items_number ON opening_balance_items(branch_id, item_number)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_items_document ON opening_balance_items(branch_id, party_type, party_id, kind, reference_key) WHERE scope = 'DOCUMENT' AND status = 'RECORDED'`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_items_remainder ON opening_balance_items(branch_id, party_type, party_id, kind) WHERE scope = 'REMAINDER' AND status = 'RECORDED'`,
    `CREATE INDEX IF NOT EXISTS idx_opening_items_party ON opening_balance_items(party_type, party_id)`,
    // B1 OPENING ACCOUNTING — die übrigen Eröffnungssalden zum 15.10.2026 als Entwurfsbelege (OB-…): gezählter Stand von
    // Kasse/Bank/Benefit (je Konto einer; Bank darf überzogen sein), alte Darlehen, sonstige Vermögenswerte und
    // Verbindlichkeiten, VAT-Eröffnungssalden. accounting bleibt PENDING (keine Buchung); Korrektur = Storno des alten und
    // neuer Beleg mit corrects_id in einer Transaktion. Synchronisiert (insert/update — gelöscht wird nie).
    `CREATE TABLE IF NOT EXISTS opening_account_items (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      item_number TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('CASH_BALANCE','BANK_BALANCE','BENEFIT_BALANCE','LOAN_RECEIVABLE','LOAN_PAYABLE','OTHER_ASSET','OTHER_LIABILITY','VAT_PAYABLE','VAT_RECEIVABLE')),
      amount REAL NOT NULL CHECK (kind = 'BANK_BALANCE' OR amount >= 0),
      reference TEXT NOT NULL,
      reference_key TEXT NOT NULL,
      reason TEXT NOT NULL,
      counterparty_type TEXT CHECK (counterparty_type IS NULL OR counterparty_type IN ('CUSTOMER','SUPPLIER','OTHER')),
      counterparty_id TEXT,
      counterparty_name TEXT,
      cutoff_date TEXT NOT NULL,
      corrects_id TEXT,
      status TEXT NOT NULL DEFAULT 'RECORDED' CHECK (status IN ('RECORDED','CANCELLED')),
      accounting TEXT NOT NULL DEFAULT 'PENDING' CHECK (accounting IN ('PENDING','POSTED')),
      action_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT,
      cancelled_at TEXT,
      cancelled_by TEXT,
      cancel_reason TEXT,
      revision INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_accounts_action ON opening_account_items(branch_id, action_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_accounts_number ON opening_account_items(branch_id, item_number)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_accounts_count ON opening_account_items(branch_id, kind) WHERE status = 'RECORDED' AND kind IN ('CASH_BALANCE','BANK_BALANCE','BENEFIT_BALANCE')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_accounts_reference ON opening_account_items(branch_id, kind, reference_key) WHERE status = 'RECORDED' AND kind NOT IN ('CASH_BALANCE','BANK_BALANCE','BENEFIT_BALANCE')`,
    `CREATE INDEX IF NOT EXISTS idx_opening_accounts_counterparty ON opening_account_items(counterparty_type, counterparty_id)`,

    // ── PURCHASE-EDIT — ein bestehender Einkauf wird bearbeitet (Owner-Entscheide D1–D14) ─────────────
    // `created_product`: 1 = diese Einkaufszeile hat ihren Artikel angelegt (Einkaufspreis und -datum des
    // Artikels gehören dann dem Einkauf, D13). NULL = Zeile von vor diesem Vertrag — Herkunft unbekannt,
    // nichts wird deshalb gesperrt oder umgedeutet.
    `ALTER TABLE purchase_lines ADD COLUMN created_product INTEGER`,
    // B6 — der Auto-Einkauf beim Einlieferer kennt seine Kommission als Spalte, nicht nur im frei
    // bearbeitbaren Vermerk. Der Nachtrag für den Bestand steht HINTER `purchase_lines.source_consignment_id`
    // (CONSIGNOR-JOINT-PURCHASE, weiter unten), weil er die Kommission der Zeilen kennen muss.
    `ALTER TABLE purchases ADD COLUMN source_consignment_id TEXT`,
    // D14 — eine falsch erfasste Zahlung wird storniert, nicht gelöscht: die Zeile bleibt mit Betrag, Weg und
    // Datum stehen, trägt ihren Storno (wann, wer, warum), und ihre Buchung ist gegengebucht.
    `ALTER TABLE purchase_payments ADD COLUMN voided_at TEXT`,
    `ALTER TABLE purchase_payments ADD COLUMN voided_by TEXT`,
    `ALTER TABLE purchase_payments ADD COLUMN void_reason TEXT`,
    // Je Bearbeitung EINE Zeile mit Pflicht-Grund und vollem Vorher/Nachher (wie `invoice_edits`). Nur
    // anfügen, nie ändern. Wie `vat_filings` nicht im Abgleichsvertrag: der Primary ist die Quelle.
    `CREATE TABLE IF NOT EXISTS purchase_edits (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      purchase_id TEXT NOT NULL,
      edit_no INTEGER NOT NULL,
      reason TEXT NOT NULL,
      kinds TEXT NOT NULL,
      correction_kind TEXT,
      old_snapshot TEXT NOT NULL,
      new_snapshot TEXT NOT NULL,
      edited_by TEXT,
      edited_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_purchase_edits_purchase ON purchase_edits(purchase_id)`,
    // D1 — die Einstandskorrektur eines schon verkauften Stücks: die Rechnung bleibt unverändert, die
    // Korrektur hat ihren eigenen Beleg und ihre eigene Buchung (COST_CORRECTION). Zwei Daten: gebucht im
    // offenen Zeitraum (`booking_date`), wirtschaftlich dem Verkauf zugeordnet (`economic_date`).
    // `amount` = Differenz des Wareneinsatzes (negativ = Einstand gesunken). `vat_status` REVIEW = die
    // mögliche VAT-Wirkung prüft der Buchhalter; nichts geht automatisch in eine Erklärung.
    `CREATE TABLE IF NOT EXISTS cost_corrections (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      correction_number TEXT NOT NULL,
      purchase_id TEXT NOT NULL,
      purchase_line_id TEXT NOT NULL,
      edit_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('ENTRY_ERROR')),
      invoice_id TEXT NOT NULL,
      invoice_line_id TEXT NOT NULL,
      product_id TEXT,
      quantity REAL NOT NULL,
      old_unit_cost REAL NOT NULL,
      new_unit_cost REAL NOT NULL,
      unit_delta REAL NOT NULL,
      amount REAL NOT NULL,
      booking_date TEXT NOT NULL,
      economic_date TEXT NOT NULL,
      sale_tax_scheme TEXT,
      vat_status TEXT NOT NULL DEFAULT 'REVIEW' CHECK (vat_status IN ('REVIEW')),
      vat_estimate REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVERSED')),
      reversed_at TEXT,
      reversed_reason TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cost_corrections_invoice_line ON cost_corrections(invoice_line_id)`,
    // ADDITIONAL COSTS & ITEM HISTORY (Owner 11.12.2026) — Kosten und Arbeiten an einem Artikel. Die Kost selbst ist IMMER eine
    // Ausgabe (`expense_id`, Betriebsaufwand); diese Zeile ordnet sie (anteilig) dem Artikel zu oder hält eine Arbeit ohne Kosten
    // fest (origin NOTE, amount 0, keine Buchung). Primary-only wie cost_corrections; PC2 liest über item_costs.product.get.
    `CREATE TABLE IF NOT EXISTS item_cost_entries (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      product_id TEXT NOT NULL REFERENCES products(id),
      entry_date TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('SHIPPING','REPAIR','POLISHING','SPARE_PARTS','OTHER')),
      description TEXT,
      amount REAL NOT NULL DEFAULT 0,
      expense_id TEXT REFERENCES expenses(id),
      supplier_id TEXT,
      origin TEXT NOT NULL CHECK (origin IN ('CREATED','LINKED','NOTE')),
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REMOVED')),
      action_id TEXT,
      payload_hash TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      updated_at TEXT,
      updated_by TEXT,
      removed_at TEXT,
      removed_by TEXT,
      remove_reason TEXT,
      revision INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE INDEX IF NOT EXISTS idx_item_cost_entries_product ON item_cost_entries(product_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_item_cost_entries_expense ON item_cost_entries(expense_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_item_cost_entries_action ON item_cost_entries(branch_id, action_id)`,
    `CREATE INDEX IF NOT EXISTS idx_cost_corrections_invoice ON cost_corrections(invoice_id)`,
    `CREATE INDEX IF NOT EXISTS idx_cost_corrections_purchase ON cost_corrections(purchase_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_corrections_number ON cost_corrections(branch_id, correction_number)`,
    // D7 — was die Rechnung über den Artikel druckt (Marke, Modell, SKU, Kategorie, Zustand, Merkmale), eingefroren in dem
    // Moment, in dem jemand diese Angaben am Artikel ÄNDERT. NULL = nie geändert: der Druck liest weiter den Artikel (der
    // dann ja noch genau so ist). So zeigt der Nachdruck einer alten Rechnung, was damals auf ihr stand.
    `ALTER TABLE invoice_lines ADD COLUMN product_snapshot TEXT`,
    // CONSIGNMENT D3 — ein tatsächlicher Geldeingang auf ein Lieferanten-Guthaben aus einer Retoure (die offene
    // Rückforderung an einen Einlieferer, der seine Auszahlung später zurückgibt): je Eingang ein Beleg mit Betrag, Weg
    // und Tag; das Guthaben (used_amount) sinkt um genau diesen Betrag. Nur am Primary (wie cost_corrections) — PC2 liest
    // über die Brücke; die Hauptbuchzeilen (SUPPLIER_CREDIT_REFUND) und das Guthaben synchronisieren normal. Kein Löschen.
    `CREATE TABLE IF NOT EXISTS supplier_credit_refunds (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      supplier_credit_id TEXT NOT NULL,
      supplier_id TEXT NOT NULL,
      consignment_id TEXT,
      amount REAL NOT NULL CHECK (amount > 0),
      method TEXT NOT NULL CHECK (method IN ('cash','bank','benefit')),
      received_at TEXT NOT NULL,
      reference TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_supplier_credit_refunds_credit ON supplier_credit_refunds(supplier_credit_id)`,
    // REPAIR-WORKSHOP-FILTER — „Is Workshop": eine reine Einordnung des Lieferanten (nur dann in Repair → Workshop
    // wählbar). Bestehende Lieferanten bleiben 0 — der Owner markiert seine Werkstätten selbst, nichts wird
    // umklassifiziert. Einkäufe, Zahlungen und Buchungen hängen nicht daran. Synchronisiert mit der Lieferantenzeile.
    `ALTER TABLE suppliers ADD COLUMN is_workshop INTEGER NOT NULL DEFAULT 0`,
    // CONSIGNOR-JOINT-PURCHASE — ein gemeinsamer Verkauf mehrerer Artikel DESSELBEN Einlieferers legt EINEN Einkauf mit einer
    // Zeile je Artikel an; jede Zeile nennt ihre Kommission. Bestehende Einkäufe bleiben unberührt: ihre Zeilen haben NULL,
    // und die Suche fällt dort auf `purchases.source_consignment_id` zurück (ein Einkauf je Kommission, wie bisher).
    `ALTER TABLE purchase_lines ADD COLUMN source_consignment_id TEXT`,
    // B6 (HOTFIX v0.8.97) — der Nachtrag der Kopfspalte, nur wo der Einkauf GENAU EINER Kommission gehört. Vorher nahm er aus
    // dem Vermerk eines GEMEINSAMEN Einkaufs (mehrere Kommissionen desselben Einlieferers, die Kommission an der Zeile, der Kopf
    // bewusst leer) bei jedem Start irgendeine Kommission — dann sahen Einlieferer-Seite, Rückforderung und Wiederfinden nur
    // noch sie. Jetzt:
    //   • nennen die Zeilen ihre Kommission: der Kopf nur, wenn alle Zeilen dieselbe EINE nennen (mehrere → bleibt leer);
    //   • Altbestand ohne Zeilen-Kommission: der Vermerk mit dem Artikel der Zeile, nur bei GENAU EINER passenden Kommission —
    //     die längere Nummer nur dann, wenn die kürzere bloß in ihr steckt (CON-1 in „CON-10"), sonst nichts geraten.
    // Ein gesetzter Kopf wird nie angefasst (keine automatische Reparatur), und geändert wird nur, was einen Wert bekommt
    // (keine neue Fassung bei jedem Start). Eine Anweisung — sie wirkt ganz oder gar nicht.
    `WITH b6_ziel AS (
       SELECT p.id AS pid, CASE
         WHEN EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.source_consignment_id IS NOT NULL)
           THEN (SELECT CASE WHEN COUNT(DISTINCT pl.source_consignment_id) = 1 THEN MIN(pl.source_consignment_id) END
                   FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.source_consignment_id IS NOT NULL)
         ELSE (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(c.id) END FROM consignments c
                WHERE c.branch_id = p.branch_id AND p.notes LIKE '%' || c.consignment_number || '%'
                  AND EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.product_id = c.product_id)
                  AND NOT EXISTS (SELECT 1 FROM consignments d
                        WHERE d.id != c.id AND d.branch_id = p.branch_id AND p.notes LIKE '%' || d.consignment_number || '%'
                          AND d.consignment_number LIKE '%' || c.consignment_number || '%'
                          AND EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.product_id = d.product_id)))
       END AS cid
       FROM purchases p
       WHERE p.source_consignment_id IS NULL AND p.notes LIKE 'Consignor payout%')
     UPDATE purchases SET source_consignment_id = (SELECT cid FROM b6_ziel WHERE b6_ziel.pid = purchases.id)
      WHERE id IN (SELECT pid FROM b6_ziel WHERE cid IS NOT NULL)`,
    // REPAIR-PICKUP-DATE — `picked_up_at` ist der TATSÄCHLICHE Tag der Abholung (gewählt, Standard heute), dieser der
    // Zeitpunkt der ERFASSUNG im ERP. Bestehende Abholungen: NULL (bei ihnen war beides dasselbe Klickdatum).
    `ALTER TABLE repairs ADD COLUMN picked_up_recorded_at TEXT`,
    // REPAIR-REOPEN — „Returned" merkt sich, woher es kam: Status und Fertig-Zeitpunkt davor (der Return überschreibt
    // `completed_at`). „Reopen" stellt genau das wieder her und leert beides. Bestehende Rückgaben: NULL.
    `ALTER TABLE repairs ADD COLUMN return_from_status TEXT`,
    `ALTER TABLE repairs ADD COLUMN return_completed_at TEXT`,
    // REPAIR-REDESIGN — die beim Anlegen gewählte Werkstatt, solange es von ihr noch keine Arbeitszeile gibt (die
    // Gebühr kommt oft erst später). Eine reine Angabe für Anzeige und Filter: sie bucht nichts, sie ist keine
    // Verbindlichkeit und keine Altgebühr (`workshop_supplier_id` bleibt dafür, wie es ist). Bestehende Reparaturen: NULL.
    `ALTER TABLE repairs ADD COLUMN planned_workshop_supplier_id TEXT`,
    // REPAIR-PREVIEW-PARITY — die Arbeitsart, die beim Anlegen für die geplante Werkstatt gewählt wurde. Ohne Gebühr gibt es
    // noch keine Zeile, die sie tragen könnte; ohne diese Spalte ginge die Auswahl still verloren. Bucht nichts.
    `ALTER TABLE repairs ADD COLUMN planned_work_type TEXT`,
    // MIXED-INVOICE P1c — die tatsächliche Rückzahlung an einen Kunden auf seinen offenen Rückzahlungsanspruch aus einer
    // Rechnungskorrektur (customer_credits status 'REFUND_DUE'): je Auszahlung ein Beleg mit Betrag, Weg und Tag; der
    // Anspruch (used_amount) sinkt um genau diesen Betrag. Spiegel von supplier_credit_refunds (D3), nur am Primary — PC2
    // liest über die Brücke; Hauptbuch (CUSTOMER_CREDIT_REFUND) und Anspruch synchronisieren normal. Kein Löschen.
    `CREATE TABLE IF NOT EXISTS customer_credit_refunds (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      customer_credit_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      invoice_id TEXT,
      amount REAL NOT NULL CHECK (amount > 0),
      method TEXT NOT NULL CHECK (method IN ('cash','bank','benefit')),
      paid_at TEXT NOT NULL,
      reference TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_customer_credit_refunds_credit ON customer_credit_refunds(customer_credit_id)`,
    // CUSTOM-ORDER K1 — der Wert einer Goldschuld aus einer Order: die Goldkosten der Order-Zeile, gebucht Soll
    // INVENTORY / Haben GOLD_LIABILITY, sobald das Gold da ist (Tag der Buchung daneben). NULL = noch nicht bewertet
    // (Altbestand, Reparatur-Goldschuld). Bucht beim Anlegen der Spalte nichts.
    `ALTER TABLE gold_payables ADD COLUMN book_value REAL`,
    `ALTER TABLE gold_payables ADD COLUMN book_value_date TEXT`,
    // CUSTOM-ORDER Review (SKU/Herkunft) — ein Artikel, der aus einer Order entsteht, trägt seine Herkunft dauerhaft
    // selbst: Art (CUSTOM_ORDER | ORDER), die Order und ihre Nummer. Gesetzt beim Anlegen im Haus, von keiner Maske
    // änderbar; überlebt Rechnungsstorno und erneute Umwandlung. Altbestand: NULL (Herkunft dann über die Order-Verknüpfung).
    `ALTER TABLE products ADD COLUMN origin_type TEXT`,
    `ALTER TABLE products ADD COLUMN origin_order_id TEXT`,
    `ALTER TABLE products ADD COLUMN origin_order_number TEXT`,
    // CUSTOM-ORDER K2 — eine Anzahlung wird auf die Rechnung ANGERECHNET, nicht zurückgedreht und neu gebucht: der
    // Geldeingang (order_payments + ORDER_PAYMENT-Buchung + Kartengebühr) bleibt, wie er war; die Rechnung bekommt eine
    // Zahlung der Art 'order_deposit' (Soll CUSTOMER_DEPOSITS / Haben AR). Je Anrechnung eine Zeile: welche Order-Zahlung,
    // welche Rechnungszahlung, welcher Betrag. Ein Storno der Rechnung setzt sie auf REVERSED — die Anzahlung ist dann
    // wieder offen. Offen ist eine Order-Zahlung um amount − Σ aktive Anrechnungen.
    `CREATE TABLE IF NOT EXISTS order_deposit_applications (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      order_payment_id TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      payment_id TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      applied_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVERSED')),
      reversed_at TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_order_deposit_applications_payment ON order_deposit_applications(order_payment_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_order_deposit_applications_invoice ON order_deposit_applications(invoice_id, status)`,
    // CUSTOM-ORDER K3a — die Begleichung einer Goldschuld in BHD, auch in Teilen: Gramm, Kurs je Gramm, Betrag, der
    // aufgelöste Anteil am Buchwert und die Differenz (Mehr-/Minderpreis), die den Einstand der Order ändert. Die Ausgabe
    // (expense_id) trägt die Lieferantenschuld und die Buchung; ist das Stück schon verkauft, steht daneben die berichtigte
    // Rechnungszeile mit altem und neuem Einstand (und bei Margin alter/neuer Margin-VAT). Storno → REVERSED.
    `CREATE TABLE IF NOT EXISTS gold_payable_settlements (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      payable_id TEXT NOT NULL,
      order_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('MONEY')),
      grams REAL NOT NULL CHECK (grams > 0),
      rate_per_gram REAL NOT NULL CHECK (rate_per_gram > 0),
      amount REAL NOT NULL CHECK (amount > 0),
      book_share REAL NOT NULL,
      difference REAL NOT NULL,
      settled_on TEXT NOT NULL,
      expense_id TEXT NOT NULL,
      invoice_id TEXT,
      invoice_line_id TEXT,
      old_unit_cost REAL,
      new_unit_cost REAL,
      old_vat_amount REAL,
      new_vat_amount REAL,
      -- CUSTOM-ORDER Review — wohin die Differenz ging: UNSOLD (Einstand des Stücks, INVENTORY), INVOICE (Rechnungszeile
      -- im offenen Quartal berichtigt) oder SEPARATE (Rechnung im geschlossenen Quartal/vor dem Stichtag: Differenz im
      -- Wareneinsatz der offenen Periode, Rechnung unverändert). vat_status: REVIEW = eine mögliche Margin-VAT-Wirkung
      -- wartet auf den gesonderten Korrekturvorgang (Schätzung in old/new_vat_amount), sonst NONE.
      cost_mode TEXT NOT NULL DEFAULT 'UNSOLD' CHECK (cost_mode IN ('UNSOLD','INVOICE','SEPARATE')),
      vat_status TEXT NOT NULL DEFAULT 'NONE' CHECK (vat_status IN ('NONE','REVIEW')),
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVERSED')),
      reversed_at TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_gold_payable_settlements_payable ON gold_payable_settlements(payable_id, status)`,

    // ── MIXED INVOICE P5 (E12, Owner D-P5-1) — Kommissionsgruppe aus Einzelstücken ──
    // Eine Aufnahme mit Menge N legt N Kommissionen (je ein Artikel) mit gemeinsamer Gruppenkennung an.
    // group_seq = Stücknummer 1..N, group_quantity = ursprüngliche Menge der Aufnahme. Rein additiv:
    // Altzeilen bleiben NULL und gelten als Gruppe aus einem Stück; kein Leser verlangt die Spalten.
    `ALTER TABLE consignments ADD COLUMN group_id TEXT`,
    `ALTER TABLE consignments ADD COLUMN group_seq INTEGER`,
    `ALTER TABLE consignments ADD COLUMN group_quantity INTEGER`,
    `CREATE INDEX IF NOT EXISTS idx_consignments_group ON consignments(group_id)`,

    // CUSTOMER ACCOUNT A2 (P1) — dieselbe Person kann Partner (gemeinsam gekaufte Artikel) UND Kunde sein. Der Partner
    // behält seine EIGENE Kennung (Beteiligungen, Bewegungen, Abrechnungen hängen weiter an `partner_id`) und zeigt nur
    // ausdrücklich auf den Kunden — gesetzt allein über „Link to client" mit Bestätigung, nie über Name oder Telefon.
    // Rein additiv: Altzeilen bleiben NULL (= nicht verknüpft). Höchstens EIN Partner je Kunde und Filiale — der Index ist
    // die Sperre gegen eine versehentliche Doppelzuordnung (wie bei der Lieferantenrolle `uq_suppliers_linked_customer`).
    `ALTER TABLE partners ADD COLUMN linked_customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_partners_linked_customer ON partners(branch_id, linked_customer_id) WHERE linked_customer_id IS NOT NULL`,

    // CUSTOMER ACCOUNT B1 — die Verrechnung einer Forderung (Rechnung) mit einer Verbindlichkeit (zuerst: Darlehen „We
    // Borrowed") desselben Kunden, ohne Geld. Je Verrechnung EINE Zeile: beide Belege, ihre beiden Zahlungszeilen
    // (Rechnungszahlung 'debt_offset' / Darlehensrückzahlung 'offset'), Betrag, Tag, Status ACTIVE → REVERSED (nie
    // gelöscht). Die Buchung steht an der Rechnungszahlung (Soll LOAN_PAYABLE / Haben AR). Die Arten sind offen
    // gehalten (Prüfung im Haus), damit Einkauf/Kommission später ohne Tabellenumbau dazukommen.
    `CREATE TABLE IF NOT EXISTS party_offsets (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      offset_number TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      receivable_type TEXT NOT NULL,
      receivable_id TEXT NOT NULL,
      receivable_payment_id TEXT NOT NULL,
      payable_type TEXT NOT NULL,
      payable_id TEXT NOT NULL,
      payable_payment_id TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      offset_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVERSED')),
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      reversed_at TEXT,
      reversed_by TEXT,
      reversal_payment_id TEXT,
      reverse_reason TEXT
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_party_offsets_number ON party_offsets(branch_id, offset_number)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_party_offsets_receivable_payment ON party_offsets(receivable_payment_id)`,
    `CREATE INDEX IF NOT EXISTS idx_party_offsets_receivable ON party_offsets(receivable_type, receivable_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_party_offsets_payable ON party_offsets(payable_type, payable_id, status)`,
    // CUSTOMER ACCOUNT C — „Settle Balance" im Kundenkonto: mehrere Zuordnungen (Rechnung ↔ Store Credit / We Borrowed)
    // unter EINER gemeinsamen Nummer STL-…. Jede Zuordnung bleibt eine eigene Zeile mit eigener `offset_number`
    // (`STL-…/1`, `/2` … — der Index oben bleibt eindeutig); `settlement_number` verbindet sie. Eine Einzelverrechnung (B1)
    // hat keine: NULL. Rein additiv, Altzeilen bleiben unverändert.
    `ALTER TABLE party_offsets ADD COLUMN settlement_number TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_party_offsets_settlement ON party_offsets(branch_id, settlement_number)`,
    // ── v0.8.101 — angehängt (jede Anweisung additiv und unabhängig; bei jedem Start ausgeführt, „schon vorhanden" übergangen) ──
    // v0.8.101 S5 (Owner E3) — Store Credit verrechnet mit einer GEBUCHTEN Partnerforderung derselben Person: je Verrechnung ein
    // Beleg; der verfügbare Saldo (amount − used_amount) sinkt um genau diesen Betrag — derselbe Saldo wie jede Einlösung.
    // Eigene Tabelle (Spiegel von customer_credit_refunds): `credit_applications` bleibt streng an Rechnungszahlungen gebunden.
    // Nur am Primary; Rückgängig setzt reversed_at (kein Löschen). Additiv — eine ältere App kennt sie nicht und braucht sie nicht.
    `CREATE TABLE IF NOT EXISTS customer_credit_offsets (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      customer_credit_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      purchase_line_id TEXT NOT NULL,
      movement_id TEXT NOT NULL,
      offset_number TEXT NOT NULL,
      offset_date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT,
      reversed_at TEXT,
      reversed_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_customer_credit_offsets_credit ON customer_credit_offsets(customer_credit_id)`,
    // v0.8.101 — Lieferantenrückgabe mit Zusatzkosten: was der Lieferant ÜBER den Rücknahmepreis hinaus für aktivierte
    // Zusatzkosten (Reparatur, Polieren, Werkstattgold) erstattet — getrennt vom Rücknahmepreis (der den Einkauf mindert).
    `ALTER TABLE purchase_returns ADD COLUMN added_cost_refund REAL NOT NULL DEFAULT 0`,
    `ALTER TABLE purchase_return_lines ADD COLUMN added_cost_refund REAL NOT NULL DEFAULT 0`,
    // v0.8.101 (Owner 11.11.2026) — „Cancel return": der Einstand je zurückgegebenem Stück (der Storno bringt es genau so zurück),
    // der Storno-Vermerk und die ECHTE Rückzahlung an den Lieferanten (Kasse/Bank/Benefit), getrennt von den Gegenbuchungen.
    `ALTER TABLE purchase_return_lines ADD COLUMN unit_cost_at_return REAL`,
    `ALTER TABLE purchase_returns ADD COLUMN cancelled_at TEXT`,
    `ALTER TABLE purchase_returns ADD COLUMN cancelled_by TEXT`,
    `ALTER TABLE purchase_returns ADD COLUMN cancel_reason TEXT`,
    `ALTER TABLE purchase_returns ADD COLUMN refund_repaid_amount REAL NOT NULL DEFAULT 0`,
    // v0.8.101 (Owner 11.11.2026) — die Art des Stornos (ENTRY_ERROR: versehentlich erfasst, nichts erstattet; REVERSED: echte
    // Rückgabe rückgängig) und der Beleg der echten Rückzahlung (Überweisungsreferenz, Quittung).
    `ALTER TABLE purchase_returns ADD COLUMN cancel_kind TEXT`,
    `ALTER TABLE purchase_returns ADD COLUMN refund_repaid_reference TEXT`,
    // v0.8.124 — die Rückzahlung an den Lieferanten hat einen eigenen, wählbaren Weg und eine eigene Kennung (Quelle
    // PURCHASE_RETURN_REPAYMENT, per „Change method" korrigierbar). NULL = ältere Storni (Weg = refund_method).
    `ALTER TABLE purchase_returns ADD COLUMN refund_repaid_method TEXT`,
    `ALTER TABLE purchase_returns ADD COLUMN refund_repaid_id TEXT`,
    // Owner 12.11.2026 — das Kostendatum einer Reparatur-Kostenzeile (JJJJ-MM-TT): Ausgabe und Kostenbuchung stehen an
    // diesem Tag (Vorgabe: Annahmedatum), unabhängig vom Zahlungstag. NULL = Altbestand (gebucht am Tag der Buchung).
    `ALTER TABLE repair_lines ADD COLUMN cost_date TEXT`,
    // ARTIKELVARIANTEN (Owner 23.11.2026, Lösung E) — Modellgruppen: je gruppiertem Artikel EINE Zeile (Artikel → Modell-
    // kennung). Bestehende Artikel, Lose, Rechnungen und Buchungen bleiben unberührt; das Gruppieren schreibt nur hier und
    // ins Audit. Nur am Primary, nicht im Abgleichsvertrag (wie vat_filings / item_participations): der Primary ist die
    // Quelle, PC2 liest dort. Ohne Zusatzindex — die Liste ist klein und wird als Ganzes gelesen. Additiv — eine ältere App
    // kennt sie nicht und braucht sie nicht.
    `CREATE TABLE IF NOT EXISTS product_models (
      product_id TEXT PRIMARY KEY,
      model_key TEXT NOT NULL
    ) WITHOUT ROWID`,
    // AGENT SALE „I collected from customer" (Owner 03.12.2026, v0.8.121) — je Transfer die Abrechnungsart und die zwei
    // Abzüge (Deduct VAT / Deduct Credit Card Fees, Standard aus). Keine Zeile = „Agent collected" wie bisher, ohne Abzüge.
    // `invoice_id` = die Kundenrechnung bei „I collected" (bleibt nach „Undo convert" stehen, damit der Anteil sicher auf
    // 0 zurückgeht). Nur am Primary, nicht im Abgleichsvertrag (wie product_models): PC2 liest über `store.agents.get`.
    `CREATE TABLE IF NOT EXISTS agent_transfer_collection (
      transfer_id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'AGENT' CHECK (mode IN ('AGENT', 'CUSTOMER')),
      deduct_vat INTEGER NOT NULL DEFAULT 0,
      deduct_card_fees INTEGER NOT NULL DEFAULT 0,
      invoice_id TEXT,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_agent_transfer_collection_invoice ON agent_transfer_collection(invoice_id)`,
    // Vormerkung der Abrechnungsart (v0.8.121, Owner 03.12.): 'AGENT' | 'CUSTOMER' | NULL (nicht vorgemerkt = wie bisher).
    // Unabhängig von den Abzügen; schützt einen für „I collected" vorgemerkten Transfer vor dem alten PC2.
    `ALTER TABLE agent_transfer_collection ADD COLUMN planned_mode TEXT`,
    // Die Bewegungen des Agentenanteils: SHARE (Anteil bzw. Differenz, vorzeichenbehaftet, nie geändert), PAYMENT (Pay agent
    // share), REPAYMENT (Rückzahlung einer Überzahlung), OFFSET (manuelle Verrechnung mit einer offenen Agent-collected-
    // Forderung, `target_transfer_id`). Storno einer Auszahlung/Verrechnung setzt reversed_at (kein Löschen). Buchung
    // je Zeile: Quelle 'AGENT_SHARE'. Nur am Primary.
    `CREATE TABLE IF NOT EXISTS agent_share_movements (
      id TEXT PRIMARY KEY,
      branch_id TEXT NOT NULL,
      transfer_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('SHARE', 'PAYMENT', 'REPAYMENT', 'OFFSET')),
      amount REAL NOT NULL,
      method TEXT,
      occurred_at TEXT NOT NULL,
      target_transfer_id TEXT,
      basis TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      reversed_at TEXT,
      reversed_by TEXT,
      reverse_reason TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_agent_share_movements_transfer ON agent_share_movements(transfer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_agent_share_movements_agent ON agent_share_movements(agent_id)`,
    `CREATE INDEX IF NOT EXISTS idx_agent_share_movements_target ON agent_share_movements(target_transfer_id)`,
    // B2.1a — eigenes Echo ausstehend (gesetzt nach Annahme durch den Server, verbraucht vom ersten passenden
    // Echo; s. core/sync/own-echo.ts). Bestand 0: alte, schon geschobene Zeilen gelten nie als Beleg.
    `ALTER TABLE sync_changelog ADD COLUMN echo_pending INTEGER NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_sync_changelog_record ON sync_changelog(table_name, record_id, id)`,
    // B2-I1 — dauerhafte Änderungskennung (Zufalls-UUID beim Mitschreiben). Bestand bleibt NULL: für historische
    // Einträge wird keine Kennung erfunden.
    `ALTER TABLE sync_changelog ADD COLUMN change_id TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_changelog_change_id ON sync_changelog(change_id) WHERE change_id IS NOT NULL`,
    // B2-G1 — Vorgangsgruppen (docs/ai/b2-sync-integritaet-audit.md §8.5/§11.6/§15). Bestand bleibt NULL: historische
    // Einträge werden nicht nachträglich gruppiert, sie gelten als Einzelgruppen. group_size = Abschlussmarke.
    `ALTER TABLE sync_changelog ADD COLUMN group_id TEXT`,
    `ALTER TABLE sync_changelog ADD COLUMN group_seq INTEGER`,
    `ALTER TABLE sync_changelog ADD COLUMN group_size INTEGER`,
    // B2-G1 §11.6 — Prüfsumme der Gruppe (Vollständigkeit, Inhalt, Reihenfolge), beim Abschluss; nur Größe > 1.
    `ALTER TABLE sync_changelog ADD COLUMN group_checksum TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_sync_changelog_group ON sync_changelog(group_id, group_seq) WHERE group_id IS NOT NULL`,
    // RECOVERY (§15.3) — lokale Markierungen der gespiegelten Primary-only-Tabellen (Trigger, primary-mirror.ts) und die
    // Marke „Bestand einmal eingereiht". Beide nie synchronisiert.
    `CREATE TABLE IF NOT EXISTS sync_mirror_dirty (seq INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, record_id TEXT NOT NULL, action TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sync_mirror_baseline (table_name TEXT PRIMARY KEY, queued_at TEXT NOT NULL, rows INTEGER NOT NULL)`,
  ];
  // RECOVERY (§15.3) — die Trigger der gespiegelten Primary-only-Tabellen (Tabellenliste: core/sync/primary-mirror.ts).
  migrations.push(...syncMirrorTriggers());
  for (const sql of migrations) {
    try { database.run(sql); } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column/i.test(msg)) {
        console.warn('Migration skipped:', msg);
      }
    }
  }

  // ADDITIONAL COSTS E1 (Owner 11.12.2026) — Stichtag: ab jetzt angelegte eigene Reparaturen buchen ihre Kosten als Aufwand;
  // ältere behalten ihre Buchungsform (repair-cost-booking `repairCapitalizes`). Einmal je Datenbank, nie überschrieben.
  try {
    const seit = new Date().toISOString();
    database.run(`INSERT INTO settings (branch_id, key, value, category, updated_at)
       SELECT 'branch-main', 'repairs.own_cost_expense_since', ?, 'system', ?
       WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'repairs.own_cost_expense_since')`, [seit, seit]);
  } catch (err) { console.warn('Repair cost cutover not set:', err); }

  // PARTNER P6 (Owner 16.12.2026) — Stichtag: ab jetzt entstandene Aufwands-Zusatzkosten (Reparaturen in Aufwandsform, Additional
  // Costs) gemeinsamer Artikel werden mit dem Partner geteilt. Ältere bleiben, wie sie sind (P1: keine automatische Änderung
  // abgeschlossener Abrechnungen; die Altfälle werden getrennt aufgelistet). Einmal je Datenbank, nie überschrieben.
  try {
    const seit = new Date().toISOString();
    database.run(`INSERT INTO settings (branch_id, key, value, category, updated_at)
       SELECT 'branch-main', 'partners.expense_cost_share_since', ?, 'system', ?
       WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'partners.expense_cost_share_since')`, [seit, seit]);
  } catch (err) { console.warn('Partner cost cutover not set:', err); }

  // STOCK CORRECTION — eine schon mit der alten Richtungsregel (nur ISSUE) angelegte Belegtabelle einmal umbauen.
  try { widenStockAdjustmentDirections(database); } catch (err) { console.warn('Stock adjustment table not widened:', err); }

  // STARTUP-MIGRATION-INTEGRITY — die historischen Bestandskorrekturen: einmal je Datenbank, nie bei jedem Start.
  try { runLegacyStockRepairsOnce(database, hadStockLots); } catch (err) { console.warn('Legacy stock repairs skipped:', err); }
  // F10 — die historische Umstellung Gold-Schmuck „New" → „Pre-Owned": einmal je Datenbank, nie bei jedem Start.
  try { runGoldConditionMigrationOnce(database, goldAllowedNew); } catch (err) { console.warn('Gold condition migration skipped:', err); }

  // STOCK-LOT-INTEGRITY — Altzeilen ohne Los einmalig einordnen (nur Zeilen ohne Merker; idempotent).
  try { classifyLegacyInvoiceLines(database); } catch (err) { console.warn('Legacy stock classification skipped:', err); }
  // INVOICE-NUMBER-FREEZE — schon vergebene Endnummern einmalig kennzeichnen (idempotent, nur NULL).
  try { backfillInvoiceNumberFinalized(database); } catch (err) { console.warn('Invoice number backfill skipped:', err); }

  // MEDIA-03A — additive inactive core media schema. Runs AFTER the migration
  // loop so every entity table the media_links scope triggers reference already
  // exists. Idempotent (all statements are IF NOT EXISTS); writes no data.
  applyMediaSchema(database);

  // Generische Daten-Heilung VOR den fachlichen Daten-Migrationen — die sollen
  // schon mit echten NULLs arbeiten.
  healSyncStringNulls(database);

  // Plan §Returns §History (Round 4) — Daten-Migration:
  // Restoriert historischen invoice.paid_amount für Invoices die durch alte Refund-Logik
  // reduziert wurden. Idempotent via settings-Flag.
  try {
    const flag = database.exec(
      `SELECT value FROM settings WHERE key = 'migration.return_paid_amount_historical_v1'`
    );
    const alreadyApplied = flag.length > 0 && flag[0].values.length > 0 && flag[0].values[0][0] === '1';
    if (!alreadyApplied) {
      // 1) paid_amount += sum der refund_paid_amount aller refundeten Returns auf dieser Invoice.
      database.run(
        `UPDATE invoices
            SET paid_amount = paid_amount + COALESCE((
              SELECT SUM(refund_paid_amount)
                FROM sales_returns
               WHERE invoice_id = invoices.id
                 AND status != 'REJECTED'
                 AND refund_paid_amount > 0
            ), 0)
          WHERE id IN (
            SELECT DISTINCT invoice_id
              FROM sales_returns
             WHERE status != 'REJECTED' AND refund_paid_amount > 0
          )`
      );
      // 2) Status korrigieren: Invoices die durch alten Auto-Cancel auf CANCELLED gesetzt
      //    wurden (paid wurde 0 → cancel), zurück auf FINAL/PARTIAL setzen.
      database.run(
        `UPDATE invoices
            SET status = CASE
              WHEN paid_amount >= gross_amount - 0.005 THEN 'FINAL'
              WHEN paid_amount > 0 THEN 'PARTIAL'
              ELSE 'DRAFT'
            END
          WHERE status = 'CANCELLED'
            AND id IN (
              SELECT DISTINCT invoice_id
                FROM sales_returns
               WHERE status != 'REJECTED' AND refund_paid_amount > 0
            )`
      );
      // Flag setzen, damit Migration nur einmal läuft.
      database.run(
        `INSERT OR REPLACE INTO settings (branch_id, key, value, category, updated_at)
         VALUES ('branch-main', 'migration.return_paid_amount_historical_v1', '1', 'system', datetime('now'))`
      );
    }
  } catch (err) {
    console.warn('paid_amount-historical migration failed:', err);
  }

  // Plan §Order — Order-Status-Vereinfachung v1:
  // Reduziert die 8 Status-Werte auf 5 (pending/arrived/notified/completed/cancelled).
  // Alte Werte deposit_received/sourcing/sourced werden auf 'pending' gemappt
  // (Zahlungs-/Beschaffungs-Stand wird ab jetzt aus order_payments + paymentStatus abgeleitet).
  // Idempotent via settings-Flag.
  try {
    const flag = database.exec(
      `SELECT value FROM settings WHERE key = 'migration.order_status_v2'`
    );
    const alreadyApplied = flag.length > 0 && flag[0].values.length > 0 && flag[0].values[0][0] === '1';
    if (!alreadyApplied) {
      database.run(
        `UPDATE orders
            SET status = 'pending',
                updated_at = datetime('now')
          WHERE status IN ('deposit_received', 'sourcing', 'sourced')`
      );
      database.run(
        `INSERT OR REPLACE INTO settings (branch_id, key, value, category, updated_at)
         VALUES ('branch-main', 'migration.order_status_v2', '1', 'system', datetime('now'))`
      );
    }
  } catch (err) {
    console.warn('order_status_v2 migration failed:', err);
  }

  // Daten-Reparatur — verwaiste Order ↔ Invoice-Verknuepfungen aufloesen.
  // sql.js erzwingt ON DELETE SET NULL nicht zuverlaessig: wurde eine aus einer
  // Order erzeugte Invoice geloescht ODER storniert, blieb order_lines.invoice_id
  // / orders.invoice_id als Geist-Referenz stehen. Folge: die Order war dauerhaft
  // gesperrt — jeder Zeilen-Delete/-Edit verlangte einen Invoice-Storno, den es
  // gar nicht mehr gab. Heilt Alt-Daten; der Vorwaerts-Fix sitzt in invoiceStore
  // (cancel/delete entkoppeln jetzt selbst). Idempotent via settings-Flag.
  try {
    const flag = database.exec(
      `SELECT value FROM settings WHERE key = 'migration.unlink_orphan_invoice_links_v1'`
    );
    const alreadyApplied = flag.length > 0 && flag[0].values.length > 0 && flag[0].values[0][0] === '1';
    if (!alreadyApplied) {
      database.run(
        `UPDATE order_lines SET invoice_id = NULL
          WHERE invoice_id IS NOT NULL
            AND invoice_id NOT IN (SELECT id FROM invoices WHERE status != 'CANCELLED')`
      );
      database.run(
        `UPDATE orders SET invoice_id = NULL, updated_at = datetime('now')
          WHERE invoice_id IS NOT NULL
            AND invoice_id NOT IN (SELECT id FROM invoices WHERE status != 'CANCELLED')`
      );
      database.run(
        `INSERT OR REPLACE INTO settings (branch_id, key, value, category, updated_at)
         VALUES ('branch-main', 'migration.unlink_orphan_invoice_links_v1', '1', 'system', datetime('now'))`
      );
    }
  } catch (err) {
    console.warn('unlink_orphan_invoice_links migration failed:', err);
  }

  // v0.7.1 — MARGIN-VAT Backfill: alte MARGIN-Invoice-Lines hatten `vat_amount = 0`
  // statt internalVat (= margin × rate / (100 + rate)). Der Convert-Flow speicherte
  // calc.vatAmount (=0 fuer MARGIN) statt calc.internalVatAmount. Folge: das
  // MARGIN_VAT-Ledger-Konto + invoice.vatAmount-Hero waren leer fuer Custom-Convert-
  // Invoices. NBR-Excel-Export ist nicht betroffen (rechnet selbst aus purchase/sale
  // Snapshots), nur das Management-Reporting + Hero-Konsistenz. Idempotent.
  try {
    const flag = database.exec(
      `SELECT value FROM settings WHERE key = 'migration.margin_vat_backfill_v1'`
    );
    const alreadyApplied = flag.length > 0 && flag[0].values.length > 0 && flag[0].values[0][0] === '1';
    if (!alreadyApplied) {
      // Recompute vat_amount fuer MARGIN-Lines mit 0 und positiver Marge.
      // Formel: vat = (line_total - purchase * qty) × rate / (100 + rate), 3 Dezimal.
      database.run(
        `UPDATE invoice_lines
            SET vat_amount = ROUND(
                  (line_total - COALESCE(purchase_price_snapshot, 0) * COALESCE(quantity, 1))
                  * COALESCE(vat_rate, 10)
                  / (100 + COALESCE(vat_rate, 10))
                  * 1000
                ) / 1000.0
          WHERE tax_scheme = 'MARGIN'
            AND COALESCE(vat_amount, 0) = 0
            AND line_total > COALESCE(purchase_price_snapshot, 0) * COALESCE(quantity, 1)`
      );
      // Re-sum invoice.vat_amount aus den korrigierten Lines, damit Hero/Liste konsistent sind.
      database.run(
        `UPDATE invoices
            SET vat_amount = COALESCE((
                  SELECT SUM(vat_amount) FROM invoice_lines WHERE invoice_id = invoices.id
                ), 0),
                updated_at = datetime('now')
          WHERE id IN (
            SELECT DISTINCT invoice_id FROM invoice_lines WHERE tax_scheme = 'MARGIN'
          )`
      );
      database.run(
        `INSERT OR REPLACE INTO settings (branch_id, key, value, category, updated_at)
         VALUES ('branch-main', 'migration.margin_vat_backfill_v1', '1', 'system', datetime('now'))`
      );
    }
  } catch (err) {
    console.warn('margin_vat_backfill_v1 migration failed:', err);
  }
}

// Replace old 7-category structure (watches, jewelry, bags, shoes, eyewear, services, diamonds)
// with the new 7-group business structure. Runs once, tracked via settings flag.
function migrateCategoriesToV2(database: Database): void {
  try {
    // Check if already done
    const existing = database.exec(
      "SELECT value FROM settings WHERE key = 'categories.migrated_to_v2'"
    );
    const done = existing.length > 0 && existing[0].values.length > 0 && existing[0].values[0][0] === '1';
    if (done) return;

    const now = new Date().toISOString();
    let branchId = 'branch-main';
    try {
      const r = database.exec("SELECT id FROM branches LIMIT 1");
      if (r.length > 0 && r[0].values.length > 0) branchId = r[0].values[0][0] as string;
    } catch { /* no branches yet */ }

    // 1. Ensure the new 7 categories exist (insert if missing by id)
    const catStmt = database.prepare(
      `INSERT OR IGNORE INTO categories (id, branch_id, name, icon, color, attributes, scope_options, condition_options, active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const cat of DEFAULT_CATEGORIES) {
      catStmt.run([
        cat.id, branchId, cat.name, cat.icon, cat.color,
        JSON.stringify(cat.attributes), JSON.stringify(cat.scopeOptions),
        JSON.stringify(cat.conditionOptions), cat.active ? 1 : 0, cat.sortOrder, now, now,
      ]);
    }
    catStmt.free();

    // 2. Map old category IDs to new ones and reassign products
    const mapping: Record<string, string> = {
      'cat-jewelry': 'cat-gold-diamond-jewellery',
      'cat-bags': 'cat-accessories',
      'cat-shoes': 'cat-accessories',
      'cat-eyewear': 'cat-accessories',
      'cat-services': 'cat-accessories',
      'cat-diamonds': 'cat-loose-gems',
    };

    for (const [oldId, newId] of Object.entries(mapping)) {
      try {
        database.run(
          `UPDATE products SET category_id = ? WHERE category_id = ?`,
          [newId, oldId]
        );
      } catch { /* products table may not exist yet */ }
    }

    // 3. Delete old categories (the ones we just re-mapped away from)
    const oldIds = Object.keys(mapping);
    for (const oldId of oldIds) {
      try {
        database.run(`DELETE FROM categories WHERE id = ?`, [oldId]);
      } catch { /* ignore */ }
    }

    // 4. Also rename any user-facing legacy name mismatch
    // (e.g. if a user had "Jewelry" with a custom id, leave it alone — only touches default IDs)

    // 5. Mark migration done
    database.run(
      `INSERT INTO settings (branch_id, key, value, category, updated_at)
       VALUES (?, 'categories.migrated_to_v2', '1', 'migration', ?)
       ON CONFLICT(branch_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [branchId, now]
    );
  } catch (err) {
    console.warn('[Migration] Category v2 migration failed:', err);
  }
}

// Plan §Product §3: 6 Plan-Kategorien (WATCH, GOLD_JEWELRY, BRANDED_GOLD_JEWELRY,
// ORIGINAL_GOLD_JEWELRY, ACCESSORY, SPARE_PART) mit Feldern aus §4.
function migrateCategoriesToV3(database: Database): void {
  try {
    const existing = database.exec(
      "SELECT value FROM settings WHERE key = 'categories.migrated_to_v3'"
    );
    const done = existing.length > 0 && existing[0].values.length > 0 && existing[0].values[0][0] === '1';
    if (done) return;

    const now = new Date().toISOString();
    let branchId = 'branch-main';
    try {
      const r = database.exec("SELECT id FROM branches LIMIT 1");
      if (r.length > 0 && r[0].values.length > 0) branchId = r[0].values[0][0] as string;
    } catch { /* */ }

    // 1. Insert the 6 Plan categories
    const catStmt = database.prepare(
      `INSERT OR IGNORE INTO categories (id, branch_id, name, icon, color, attributes, scope_options, condition_options, active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const cat of DEFAULT_CATEGORIES) {
      catStmt.run([
        cat.id, branchId, cat.name, cat.icon, cat.color,
        JSON.stringify(cat.attributes), JSON.stringify(cat.scopeOptions),
        JSON.stringify(cat.conditionOptions), cat.active ? 1 : 0, cat.sortOrder, now, now,
      ]);
    }
    catStmt.free();

    // 2. Upgrade existing Plan categories if already present (force attributes to new spec)
    for (const cat of DEFAULT_CATEGORIES) {
      try {
        database.run(
          `UPDATE categories SET attributes = ?, scope_options = ?, condition_options = ?, name = ?, icon = ?, color = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
          [
            JSON.stringify(cat.attributes), JSON.stringify(cat.scopeOptions),
            JSON.stringify(cat.conditionOptions), cat.name, cat.icon, cat.color, cat.sortOrder, now, cat.id,
          ]
        );
      } catch { /* */ }
    }

    // 3. Map legacy v2 category IDs → new v3 (Plan) category IDs
    const mapping: Record<string, string> = {
      'cat-watches': 'cat-watch',
      'cat-gold-diamond-jewellery': 'cat-branded-gold-jewelry',
      'cat-original-jewellery': 'cat-original-gold-jewelry',
      'cat-customize-jewellery': 'cat-gold-jewelry',
      'cat-accessories': 'cat-accessory',
      'cat-parts': 'cat-spare-part',
      'cat-loose-gems': 'cat-gold-jewelry',  // kein direktes Plan-Pendant, Default nach GOLD_JEWELRY
    };
    for (const [oldId, newId] of Object.entries(mapping)) {
      try {
        database.run(`UPDATE products SET category_id = ? WHERE category_id = ?`, [newId, oldId]);
      } catch { /* */ }
    }

    // 4. Delete old v2 categories
    for (const oldId of Object.keys(mapping)) {
      try {
        database.run(`DELETE FROM categories WHERE id = ?`, [oldId]);
      } catch { /* */ }
    }

    // 5. Mark done
    database.run(
      `INSERT INTO settings (branch_id, key, value, category, updated_at)
       VALUES (?, 'categories.migrated_to_v3', '1', 'migration', ?)
       ON CONFLICT(branch_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [branchId, now]
    );
  } catch (err) {
    console.warn('[Migration] Category v3 migration failed:', err);
  }
}

// Stock-Lots Backfill (Phase 1) — einmalig:
//  - jede non-CANCELLED purchase_line wird ein Lot mit qty_total = quantity, unit_cost = unit_price
//  - jede invoice_line in non-CANCELLED Invoices wird FIFO an das aelteste passende Lot gehaengt;
//    qty_remaining wird entsprechend reduziert (clamp bei 0)
// Idempotent via settings-Flag 'migration.stock_lots_backfill_v1'.
function backfillStockLots(database: Database): void {
  try {
    const flag = database.exec(
      `SELECT value FROM settings WHERE key = 'migration.stock_lots_backfill_v1'`
    );
    const alreadyApplied = flag.length > 0 && flag[0].values.length > 0 && flag[0].values[0][0] === '1';
    if (alreadyApplied) return;

    const now = new Date().toISOString();

    // Clean-Slate fuer Re-Runs: ein vorheriger Migrationsversuch konnte Lots
    // anlegen aber das Flag nicht setzen (z.B. SQL-Fehler in Schritt 2).
    // Da ohne Flag noch nichts produktiv Lots benutzt, koennen wir hier safe leeren.
    database.run(`UPDATE invoice_lines SET lot_id = NULL WHERE lot_id IS NOT NULL`);
    database.run(`DELETE FROM stock_lots`);

    // 1) Lots aus bestehenden purchase_lines (nur Purchases mit Produkt-Bezug, nicht CANCELLED).
    const lineRes = database.exec(
      `SELECT pl.id, pl.purchase_id, pl.product_id, pl.quantity, pl.unit_price,
              p.purchase_date, p.branch_id, p.status
         FROM purchase_lines pl
         JOIN purchases p ON p.id = pl.purchase_id
        WHERE pl.product_id IS NOT NULL
          AND p.status != 'CANCELLED'`
    );
    let lotsCreated = 0;
    if (lineRes.length > 0) {
      for (const row of lineRes[0].values) {
        const [lineId, purchaseId, productId, quantity, unitPrice, purchaseDate, branchId] = row as [
          string, string, string, number, number, string | null, string, string,
        ];
        const lotId = uuid();
        const qty = Number(quantity) || 0;
        if (qty <= 0) continue;
        database.run(
          `INSERT INTO stock_lots
             (id, branch_id, product_id, purchase_id, purchase_line_id,
              unit_cost, qty_total, qty_remaining, status, acquired_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
          [lotId, branchId, productId, purchaseId, lineId,
           Number(unitPrice) || 0, qty, qty, purchaseDate || now, now]
        );
        lotsCreated++;
      }
    }

    // 2) invoice_lines an Lots haengen (FIFO nach acquired_at, dann id) und qty_remaining reduzieren.
    //    Nur fuer non-CANCELLED Invoices. Greedy: Pro invoice_line das aelteste Lot, das noch
    //    ausreicht; sonst irgendein aelteste mit qty_remaining > 0; sonst irgendeinen Lot fuer
    //    das Produkt (Fallback fuer historische Inkonsistenzen).
    const ilRes = database.exec(
      `SELECT il.id, il.product_id, COALESCE(il.quantity, 1) AS qty
         FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
        WHERE il.lot_id IS NULL
          AND i.status != 'CANCELLED'
        ORDER BY i.issued_at ASC, i.created_at ASC, il.position ASC`
    );
    let linesLinked = 0;
    let linesUnmatched = 0;
    if (ilRes.length > 0) {
      for (const row of ilRes[0].values) {
        const [ilId, productId, qtyRaw] = row as [string, string, number];
        const qty = Number(qtyRaw) || 1;

        // erst Lot suchen das den vollen Bedarf deckt
        let lotRes = database.exec(
          `SELECT id, qty_remaining FROM stock_lots
            WHERE product_id = ? AND status = 'ACTIVE' AND qty_remaining >= ?
            ORDER BY acquired_at ASC, id ASC LIMIT 1`,
          [productId, qty]
        );
        // Fallback: irgendein Lot mit Restbestand
        if (lotRes.length === 0 || lotRes[0].values.length === 0) {
          lotRes = database.exec(
            `SELECT id, qty_remaining FROM stock_lots
              WHERE product_id = ? AND status = 'ACTIVE' AND qty_remaining > 0
              ORDER BY acquired_at ASC, id ASC LIMIT 1`,
            [productId]
          );
        }
        // Letzter Fallback: irgendein Lot fuer das Produkt (auch wenn leer) — historische Daten.
        if (lotRes.length === 0 || lotRes[0].values.length === 0) {
          lotRes = database.exec(
            `SELECT id, qty_remaining FROM stock_lots
              WHERE product_id = ?
              ORDER BY acquired_at ASC, id ASC LIMIT 1`,
            [productId]
          );
        }

        if (lotRes.length === 0 || lotRes[0].values.length === 0) {
          linesUnmatched++;
          continue;
        }

        const [lotId, lotRem] = lotRes[0].values[0] as [string, number];
        const newRem = Math.max(0, Number(lotRem) - qty);
        const newStatus = newRem <= 0 ? 'EXHAUSTED' : 'ACTIVE';
        database.run(`UPDATE invoice_lines SET lot_id = ? WHERE id = ?`, [lotId, ilId]);
        database.run(
          `UPDATE stock_lots SET qty_remaining = ?, status = ? WHERE id = ?`,
          [newRem, newStatus, lotId]
        );
        linesLinked++;
      }
    }

    database.run(
      `INSERT INTO settings (branch_id, key, value, category, updated_at)
       VALUES ('branch-main', 'migration.stock_lots_backfill_v1', '1', 'migration', ?)
       ON CONFLICT(branch_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [now]
    );

    console.info(
      `[Migration] stock_lots backfill v1: ${lotsCreated} Lots erzeugt, ` +
      `${linesLinked} invoice_lines verknuepft, ${linesUnmatched} ohne Lot (historisch).`
    );
  } catch (err) {
    console.warn('[Migration] stock_lots backfill failed:', err);
  }
}

// Phase 7 Reconcile — syncronisiert products.quantity einmalig mit Σ qty_remaining
// aus den Lots. Behebt den Daten-Skew bei Produkten die mehrere Purchases bekommen haben
// ohne dass der Legacy products.quantity hochgezogen wurde. Idempotent via Flag.
function reconcileProductQuantities(database: Database): void {
  try {
    const flag = database.exec(
      `SELECT value FROM settings WHERE key = 'migration.product_quantity_reconcile_v1'`
    );
    const alreadyApplied = flag.length > 0 && flag[0].values.length > 0 && flag[0].values[0][0] === '1';
    if (alreadyApplied) return;

    const before = database.exec(
      `SELECT COUNT(*) FROM products p
        WHERE EXISTS (SELECT 1 FROM stock_lots sl
                       WHERE sl.product_id = p.id
                         AND sl.status != 'CANCELLED'
                         AND sl.qty_remaining > 0)
          AND p.quantity != (SELECT COALESCE(SUM(sl.qty_remaining), 0)
                               FROM stock_lots sl
                              WHERE sl.product_id = p.id
                                AND sl.status != 'CANCELLED'
                                AND sl.qty_remaining > 0)`
    );
    const driftedCount = before.length > 0 ? Number(before[0].values[0][0]) || 0 : 0;

    database.run(
      `UPDATE products
          SET quantity = (
            SELECT COALESCE(SUM(qty_remaining), 0)
              FROM stock_lots
             WHERE stock_lots.product_id = products.id
               AND stock_lots.status != 'CANCELLED'
               AND stock_lots.qty_remaining > 0
          )
        WHERE id IN (
          SELECT DISTINCT product_id FROM stock_lots
           WHERE status != 'CANCELLED' AND qty_remaining > 0
        )`
    );

    const now = new Date().toISOString();
    database.run(
      `INSERT INTO settings (branch_id, key, value, category, updated_at)
       VALUES ('branch-main', 'migration.product_quantity_reconcile_v1', '1', 'migration', ?)
       ON CONFLICT(branch_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [now]
    );

    console.info(`[Migration] product_quantity reconcile v1: ${driftedCount} Produkte angepasst.`);
  } catch (err) {
    console.warn('[Migration] product_quantity reconcile failed:', err);
  }
}

// Consumed-Products Backfill (2026-05-18) — alte Production-Records haben Input-
// Produkte hart geloescht (DELETE FROM products). Damit die Detail-Page und der
// neue Consumed-Filter in Collection trotzdem die historischen Input-Items zeigt,
// werden hier aus production_inputs.product_snapshot fehlende Product-Rows neu
// angelegt mit stock_status='consumed'. Idempotent ueber settings-Flag.
function backfillConsumedProducts(database: Database): void {
  try {
    const flagRes = database.exec(
      `SELECT value FROM settings WHERE key = 'migration.consumed_products_backfill_v1' LIMIT 1`
    );
    if (flagRes.length > 0 && flagRes[0].values.length > 0 && flagRes[0].values[0][0]) {
      return;
    }

    // Alle production_inputs deren product_id nicht mehr existiert
    const res = database.exec(`
      SELECT pi.product_id, pi.product_snapshot, pi.input_value,
             pr.branch_id, pr.production_date, pr.created_at
        FROM production_inputs pi
        JOIN production_records pr ON pr.id = pi.record_id
       WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.id = pi.product_id)
    `);

    let restored = 0;
    if (res.length > 0) {
      for (const row of res[0].values) {
        const productId = row[0] as string;
        const snapshotRaw = row[1] as string | null;
        const inputValue = (row[2] as number) || 0;
        const branchId = (row[3] as string) || 'branch-main';
        const prodDate = row[4] as string | null;
        const createdAt = (row[5] as string) || new Date().toISOString();

        if (!snapshotRaw) continue;
        let snap: {
          categoryId?: string; brand?: string; name?: string; sku?: string;
          condition?: string; attributes?: Record<string, unknown>; images?: string[];
          purchasePrice?: number;
        };
        try { snap = JSON.parse(snapshotRaw); } catch { continue; }

        try {
          database.run(
            `INSERT INTO products (id, branch_id, category_id, brand, name, sku, condition, scope_of_delivery,
              purchase_date, purchase_price, purchase_currency, stock_status, tax_scheme, expected_margin, days_in_stock,
              supplier_name, notes, images, attributes, source_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'BHD', 'consumed', 'MARGIN', NULL, 0, NULL, ?, ?, ?, 'OWN', ?, ?)`,
            [
              productId, branchId,
              snap.categoryId || 'cat-watch',
              (snap.brand || '').trim(),
              (snap.name || '').trim(),
              snap.sku || null,
              snap.condition || '',
              prodDate,
              typeof snap.purchasePrice === 'number' ? snap.purchasePrice : inputValue,
              'Restored from production snapshot',
              JSON.stringify(snap.images || []),
              JSON.stringify(snap.attributes || {}),
              createdAt, createdAt,
            ]
          );
          restored++;
        } catch (err) {
          console.warn('[Migration] consumed backfill row failed:', productId, err);
        }
      }
    }

    // Sichere zusaetzlich: existierende Produkte die in production_inputs auftauchen
    // aber NICHT consumed sind (z.B. weil das alte DELETE schiefging) auf consumed.
    database.run(`
      UPDATE products
         SET stock_status = 'consumed'
       WHERE id IN (SELECT product_id FROM production_inputs)
         AND stock_status NOT IN ('consumed', 'CONSUMED')
    `);

    const now = new Date().toISOString();
    database.run(
      `INSERT INTO settings (branch_id, key, value, category, updated_at)
       VALUES ('branch-main', 'migration.consumed_products_backfill_v1', '1', 'migration', ?)
       ON CONFLICT(branch_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [now]
    );

    console.info(`[Migration] consumed products backfill v1: ${restored} Produkte wiederhergestellt.`);
  } catch (err) {
    console.warn('[Migration] consumed products backfill failed:', err);
  }
}

// PRODUCT-LEFTOVERS — Upload-Belege und aktive Foto-Verknuepfungen von Artikeln, deren Loeschen protokolliert ist (auch von vor
// diesem Stand, als das Loeschen sie stehen liess). Bei jedem Start, ohne Merker: findet es nichts, schreibt es nichts.
// Fehler sind nicht fatal — dann bleibt alles wie es war. Wahr, wenn etwas entfernt wurde.
function sweepProductLeftovers(database: Database): boolean {
  try {
    database.run('SAVEPOINT product_leftovers_sweep');
    try {
      const r = sweepDeletedProductLeftovers(database as unknown as LeftoverDb);
      database.run('RELEASE product_leftovers_sweep');
      const changed = r.receipts + r.links + r.models > 0;
      if (changed) console.info(`[Migration] product leftovers: ${r.products} geloeschte Artikel — ${r.receipts} Belege, ${r.links} Foto-Verknuepfungen, ${r.models} Modell-Zuordnungen entfernt.`);
      return changed;
    } catch (err) {
      database.run('ROLLBACK TO product_leftovers_sweep');
      database.run('RELEASE product_leftovers_sweep');
      throw err;
    }
  } catch (err) {
    console.warn('[Migration] product leftovers sweep failed:', err);
    return false;
  }
}

// Der Schema-TEXT, nicht PRAGMA schema_version: einige Trigger werden bei jedem Start neu angelegt
// (gleicher Text, neue Versionsnummer) — das ist keine Aenderung, die gespeichert werden muesste.
function schemaSignatureOf(d: Database): string {
  const r = d.exec("SELECT group_concat(type || ':' || name || ':' || COALESCE(sql, ''), char(10)) FROM (SELECT type, name, sql FROM sqlite_master ORDER BY type, name)");
  return String(r[0]?.values?.[0]?.[0] ?? '');
}

export async function initDatabase(): Promise<Database> {
  if (db) return db;

  const SQL = await initSqlJs({ locateFile: () => wasmUrl });

  const saved = await loadSavedDb();
  // CENTRAL-C6-P1 — es gibt eine Datei, aber wir kommen nicht an sie heran. Hier endet der
  // Start. Kein frischer Bestand, kein Speichern, keine Bereitschaft: alles, was danach kaeme,
  // schriebe frueher oder spaeter eine leere Datenbank an die Stelle der vorhandenen. Ein
  // neuer Bestand entsteht ausschliesslich, wenn BEWIESEN ist, dass es keine Datei gibt.
  if (saved.kind === 'unreadable') {
    throw new DatabaseRecoveryRequiredError(saved.reason);
  }
  if (saved.kind === 'bytes') {
    try {
      db = new SQL.Database(saved.data);
      const schemaBefore = schemaSignatureOf(db);
      db.run(SCHEMA);
      runMigrations(db);
      migrateCategoriesToV2(db);
      migrateCategoriesToV3(db);
      migrateCategoryStonesV1(db);
      backfillStockLots(db);
      reconcileProductQuantities(db);
      backfillConsumedProducts(db);
      const leftoversRemoved = sweepProductLeftovers(db);
      // Die Migrationen aendern nur den Stand im Speicher. Der Primary-Server (Rust) liest aber die
      // DATEI — bis zum ersten fachlichen Speichern fehlten ihm neue Spalten (z. B. line_key), und
      // seine Medienfreigabe antwortete fuer ALLE Bilder 404. Hat sich das Schema geaendert, den
      // migrierten Stand einmal zurueckschreiben (dieselbe Datei, die gerade geladen wurde).
      // Dasselbe fuer entfernte Foto-Verknuepfungen: Sicherung und Medien-Erreichbarkeit (Rust) lesen die DATEI.
      if (schemaSignatureOf(db) !== schemaBefore || leftoversRemoved) {
        void saveDatabase().catch((err) => console.warn('[DB] saving the migrated schema failed:', err));
      }
    } catch (err) {
      // Die Bytes sind da, lassen sich aber nicht oeffnen oder wandern. Frueher wurde hier eine
      // frische Datenbank angelegt und weitergearbeitet — das ist genau der Weg, auf dem der
      // vorhandene Bestand verloren ging. Jetzt bleibt die Datei unangetastet liegen, und der
      // Benutzer bekommt den Wiederherstellungsweg gezeigt, statt eine leere Anwendung.
      db = null;
      if (isTauri()) throw new DatabaseRecoveryRequiredError(`open failed: ${String(err)}`);
      // Im Entwicklungsbrowser gibt es nichts zu verlieren: dort weiterhin der Demobestand.
      console.warn('DB load failed, creating fresh (browser only):', err);
      db = new SQL.Database();
      db.run(SCHEMA);
      runMigrations(db);
      await seedFreshDatabase(db);
      migrateCategoriesToV2(db);
      migrateCategoriesToV3(db);
      migrateCategoryStonesV1(db);
      backfillStockLots(db);
      reconcileProductQuantities(db);
      backfillConsumedProducts(db);
    }
  } else {
    db = new SQL.Database();
    db.run(SCHEMA);
    runMigrations(db);
    // Tauri: clean start. Browser: demo data for development.
    if (isTauri()) {
      await seedCleanDatabase(db);
    } else {
      await seedFreshDatabase(db);
    }
    migrateCategoriesToV2(db);
    migrateCategoryStonesV1(db);
    backfillStockLots(db);
    reconcileProductQuantities(db);
    backfillConsumedProducts(db);
  }

  // MEDIA-04A-3B2B-R3 — complete any half-published create-batch, once per
  // epoch. Fire-and-forget + fail-safe: it must never block or fail init.
  void triggerStartupMediaRecoverySafe();

  return db;
}

/** Fire-and-forget startup media recovery via a dynamic import (avoids a static
 *  circular dependency with the store). Never throws. */
async function triggerStartupMediaRecoverySafe(): Promise<void> {
  try {
    const { triggerStartupMediaRecovery } = await import('../../stores/productStore');
    await triggerStartupMediaRecovery();
  } catch {
    // Non-fatal: the resolver keeps showing `pending`, never a partial gallery.
  }
}

async function hashPassword(password: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(password + 'lataif_salt_2026');
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── Clean start (Tauri) — only owner account, settings, categories ──
async function seedCleanDatabase(database: Database): Promise<void> {
  const now = new Date().toISOString();

  database.run(
    `INSERT INTO tenants (id, name, slug, plan, active, max_branches, max_users, created_at, updated_at)
     VALUES ('tenant-1', 'My Business', 'mybiz', 'enterprise', 1, 10, 50, ?, ?)`,
    [now, now]
  );

  database.run(
    `INSERT INTO branches (id, tenant_id, name, country, currency, address, created_at, updated_at)
     VALUES ('branch-main', 'tenant-1', 'Main Branch', 'BH', 'BHD', '', ?, ?)`,
    [now, now]
  );

  const hash = await hashPassword('admin');
  database.run(
    `INSERT INTO users (id, tenant_id, email, password_hash, name, active, created_at, updated_at)
     VALUES ('user-owner', 'tenant-1', 'admin@lataif.com', ?, 'Admin', 1, ?, ?)`,
    [hash, now, now]
  );
  database.run(
    `INSERT INTO user_branches (user_id, branch_id, role, is_default, created_at)
     VALUES ('user-owner', 'branch-main', 'ADMIN', 1, ?)`, [now]
  );

  const settings = [
    ['vat.standard_rate', '10', 'tax'],
    ['vat.margin_rate', '10', 'tax'],
    ['tax.default_scheme', 'MARGIN', 'tax'],
    ['currency.default', 'BHD', 'general'],
    ['offer.number_prefix', 'OFF', 'numbering'],
    ['invoice.number_prefix', 'INV', 'numbering'],
    ['company.name', '', 'company'],
  ];
  const settingsStmt = database.prepare(
    `INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main', ?, ?, ?, ?)`
  );
  for (const [key, value, cat] of settings) {
    settingsStmt.run([key, value, cat, now]);
  }
  settingsStmt.free();

  const catStmt = database.prepare(
    `INSERT INTO categories (id, branch_id, name, icon, color, attributes, scope_options, condition_options, active, sort_order, created_at, updated_at)
     VALUES (?, 'branch-main', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const cat of DEFAULT_CATEGORIES) {
    catStmt.run([
      cat.id, cat.name, cat.icon, cat.color,
      JSON.stringify(cat.attributes), JSON.stringify(cat.scopeOptions),
      JSON.stringify(cat.conditionOptions), cat.active ? 1 : 0, cat.sortOrder, now, now,
    ]);
  }
  catStmt.free();

  saveDatabase();
}

// ── Full seed with demo data (Browser) ──
async function seedFreshDatabase(database: Database): Promise<void> {
  const now = new Date().toISOString();

  // ── Create default tenant ──
  database.run(
    `INSERT INTO tenants (id, name, slug, plan, active, max_branches, max_users, created_at, updated_at)
     VALUES ('tenant-1', 'LATAIF Trading', 'lataif', 'enterprise', 1, 10, 50, ?, ?)`,
    [now, now]
  );

  // ── Create branches ──
  database.run(
    `INSERT INTO branches (id, tenant_id, name, country, currency, address, created_at, updated_at)
     VALUES ('branch-main', 'tenant-1', 'Manama HQ', 'BH', 'BHD', 'Manama, Bahrain', ?, ?)`,
    [now, now]
  );
  database.run(
    `INSERT INTO branches (id, tenant_id, name, country, currency, address, created_at, updated_at)
     VALUES ('branch-dubai', 'tenant-1', 'Dubai Showroom', 'AE', 'AED', 'Dubai Mall, Dubai', ?, ?)`,
    [now, now]
  );

  // ── Create users ──
  const hash = await hashPassword('admin');
  const salesHash = await hashPassword('sales');

  // Owner: Ali Mansoor (ali@lataif.com / admin)
  database.run(
    `INSERT INTO users (id, tenant_id, email, password_hash, name, active, created_at, updated_at)
     VALUES ('user-owner', 'tenant-1', 'ali@lataif.com', ?, 'Ali Mansoor', 1, ?, ?)`,
    [hash, now, now]
  );
  database.run(
    `INSERT INTO user_branches (user_id, branch_id, role, is_default, created_at)
     VALUES ('user-owner', 'branch-main', 'ADMIN', 1, ?)`, [now]
  );
  database.run(
    `INSERT INTO user_branches (user_id, branch_id, role, is_default, created_at)
     VALUES ('user-owner', 'branch-dubai', 'ADMIN', 0, ?)`, [now]
  );

  // Sales 1: Youssef (youssef@lataif.com / sales)
  database.run(
    `INSERT INTO users (id, tenant_id, email, password_hash, name, active, created_at, updated_at)
     VALUES ('user-sales-1', 'tenant-1', 'youssef@lataif.com', ?, 'Youssef Al-Rashid', 1, ?, ?)`,
    [salesHash, now, now]
  );
  database.run(
    `INSERT INTO user_branches (user_id, branch_id, role, is_default, created_at)
     VALUES ('user-sales-1', 'branch-main', 'SALES', 1, ?)`, [now]
  );

  // Sales 2: Layla (layla@lataif.com / sales)
  database.run(
    `INSERT INTO users (id, tenant_id, email, password_hash, name, active, created_at, updated_at)
     VALUES ('user-sales-2', 'tenant-1', 'layla@lataif.com', ?, 'Layla Hassan', 1, ?, ?)`,
    [salesHash, now, now]
  );
  database.run(
    `INSERT INTO user_branches (user_id, branch_id, role, is_default, created_at)
     VALUES ('user-sales-2', 'branch-main', 'SALES', 1, ?)`, [now]
  );

  // Manager: Omar (omar@lataif.com / admin)
  database.run(
    `INSERT INTO users (id, tenant_id, email, password_hash, name, active, created_at, updated_at)
     VALUES ('user-manager', 'tenant-1', 'omar@lataif.com', ?, 'Omar Khalil', 1, ?, ?)`,
    [hash, now, now]
  );
  database.run(
    `INSERT INTO user_branches (user_id, branch_id, role, is_default, created_at)
     VALUES ('user-manager', 'branch-main', 'manager', 1, ?)`, [now]
  );
  database.run(
    `INSERT INTO user_branches (user_id, branch_id, role, is_default, created_at)
     VALUES ('user-manager', 'branch-dubai', 'manager', 0, ?)`, [now]
  );

  // ── Default settings ──
  const settings = [
    ['vat.standard_rate', '10', 'tax'],
    ['vat.margin_rate', '10', 'tax'],
    ['tax.default_scheme', 'MARGIN', 'tax'],
    ['currency.default', 'BHD', 'general'],
    ['offer.number_prefix', 'OFF', 'numbering'],
    ['invoice.number_prefix', 'INV', 'numbering'],
    ['company.name', 'LATAIF', 'company'],
  ];
  const settingsStmt = database.prepare(
    `INSERT INTO settings (branch_id, key, value, category, updated_at) VALUES ('branch-main', ?, ?, ?, ?)`
  );
  for (const [key, value, cat] of settings) {
    settingsStmt.run([key, value, cat, now]);
  }
  settingsStmt.free();

  // ── Default categories ──
  const catStmt = database.prepare(
    `INSERT INTO categories (id, branch_id, name, icon, color, attributes, scope_options, condition_options, active, sort_order, created_at, updated_at)
     VALUES (?, 'branch-main', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const cat of DEFAULT_CATEGORIES) {
    catStmt.run([
      cat.id, cat.name, cat.icon, cat.color,
      JSON.stringify(cat.attributes), JSON.stringify(cat.scopeOptions),
      JSON.stringify(cat.conditionOptions), cat.active ? 1 : 0, cat.sortOrder, now, now,
    ]);
  }
  catStmt.free();

  // ── Demo products ──
  const products = [
    { id: 'p-1', catId: 'cat-watches', brand: 'Rolex', name: 'Submariner Date', sku: '126610LN', condition: 'Pre-Owned', pp: 38200, sp: 45500, tax: 'MARGIN', scope: ['Box','Papers','Warranty Card'], loc: 'Main Safe, Shelf B3', supplier: 'Swiss Watch Trading LLC', attrs: { reference_no:'126610LN', serial_no:'9K2X7842', dial:'Black', case_material:'Oystersteel', case_size:41, movement:'Cal. 3235', year:2023 }},
    { id: 'p-2', catId: 'cat-watches', brand: 'Patek Philippe', name: 'Nautilus', sku: '5711/1A', condition: 'Pre-Owned', pp: 243000, sp: 285000, tax: 'MARGIN', scope: ['Box','Papers'], attrs: { reference_no:'5711/1A-010', dial:'Blue', case_material:'Stainless Steel', case_size:40, movement:'Cal. 26-330 S C', year:2021 }},
    { id: 'p-3', catId: 'cat-watches', brand: 'Audemars Piguet', name: 'Royal Oak', sku: '15500ST', condition: 'Unworn', pp: 55000, sp: 68000, tax: 'MARGIN', scope: ['Box','Papers','Warranty Card'], attrs: { reference_no:'15500ST.OO.1220ST.01', dial:'Blue', case_material:'Stainless Steel', case_size:41, year:2022 }},
    { id: 'p-4', catId: 'cat-watches', brand: 'Richard Mille', name: 'RM 011', sku: 'RM011', condition: 'Pre-Owned', pp: 185000, sp: 220000, tax: 'MARGIN', scope: ['Box','Papers'], attrs: { reference_no:'RM 011', dial:'Skeleton', case_material:'Titanium', case_size:50, year:2020 }},
    { id: 'p-5', catId: 'cat-jewelry', brand: 'Cartier', name: 'Love Bracelet', condition: 'New', pp: 6200, sp: 8500, tax: 'VAT_10', scope: ['Box','Certificate'], attrs: { type:'Bracelet', metal:'18K Yellow Gold' }},
    { id: 'p-6', catId: 'cat-jewelry', brand: 'Van Cleef & Arpels', name: 'Alhambra Necklace', condition: 'New', pp: 12800, sp: 16500, tax: 'VAT_10', scope: ['Box','Certificate'], attrs: { type:'Necklace', metal:'18K Rose Gold', main_stone:'Mother of Pearl' }},
    { id: 'p-7', catId: 'cat-bags', brand: 'Hermes', name: 'Birkin 30', condition: 'Excellent', pp: 42000, sp: 55000, tax: 'MARGIN', scope: ['Box','Dust Bag','Lock & Key','Clochette'], attrs: { material:'Togo Leather', color:'Gold', size:'30cm', hardware:'Gold' }},
    { id: 'p-8', catId: 'cat-bags', brand: 'Hermes', name: 'Kelly 28', condition: 'Very Good', pp: 32000, sp: 42000, tax: 'MARGIN', scope: ['Box','Dust Bag','Strap'], attrs: { material:'Epsom Leather', color:'Black', size:'28cm', hardware:'Palladium' }},
    { id: 'p-9', catId: 'cat-bags', brand: 'Chanel', name: 'Classic Flap Medium', condition: 'Excellent', pp: 8500, sp: 11200, tax: 'MARGIN', scope: ['Box','Dust Bag','Care Card'], attrs: { material:'Caviar', color:'Black', size:'Medium', hardware:'Gold' }},
    { id: 'p-10', catId: 'cat-eyewear', brand: 'Chrome Hearts', name: 'Bone Prone I', condition: 'New', pp: 2800, sp: 4200, tax: 'VAT_10', scope: ['Case','Box','Cloth'], attrs: { type:'Sunglasses', frame_material:'Titanium & Silver', frame_color:'Matte Black' }},
    { id: 'p-11', catId: 'cat-shoes', brand: 'Louis Vuitton', name: 'LV Trainer', condition: 'New', pp: 1200, sp: 1800, tax: 'VAT_10', scope: ['Box','Dust Bags'], attrs: { size_eu:43, material:'Calf Leather', color:'White/Green', style:'Sneakers' }},
  ];

  const pStmt = database.prepare(
    `INSERT INTO products (id, branch_id, category_id, brand, name, sku, condition, scope_of_delivery,
      storage_location, purchase_date, purchase_price, purchase_currency, planned_sale_price,
      min_sale_price, max_sale_price,
      stock_status, tax_scheme, expected_margin, days_in_stock, supplier_name, images, attributes, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'BHD', ?, ?, ?, 'in_stock', ?, ?, 0, ?, '[]', ?, ?, ?, 'user-owner')`
  );
  for (const p of products) {
    // Auto-generate sales range: min = 90% of sale price, max = 110%
    const minSp = p.sp ? Math.round(p.sp * 0.9) : null;
    const maxSp = p.sp ? Math.round(p.sp * 1.1) : null;
    pStmt.run([
      p.id, p.catId, p.brand, p.name, p.sku || null, p.condition,
      JSON.stringify(p.scope || []), p.loc || null, now.split('T')[0],
      p.pp, p.sp, minSp, maxSp, p.tax, p.sp - p.pp, p.supplier || null,
      JSON.stringify(p.attrs || {}), now, now,
    ]);
  }
  pStmt.free();

  // ── Demo customers ──
  // M-01: keine Fake-LTV-Werte (total_revenue/total_profit/purchase_count) mehr —
  // Kunden-Umsatz wird aus den Invoices abgeleitet; erfundene Zahlen wuerden den
  // SSOT-Anzeigen sichtbar widersprechen. Spalten bleiben auf DEFAULT 0.
  const customers = [
    { id:'c-1', fn:'Ahmed', ln:'Al-Khalifa', co:'Al-Khalifa Holdings', ph:'+973 3912 4455', wa:'+973 3912 4455', vip:2, prefs:['Rolex','Patek Philippe','Audemars Piguet'], bmin:30000, bmax:350000, stage:'active' },
    { id:'c-2', fn:'Fatima', ln:'Hassan', ph:'+973 3855 2200', vip:1, prefs:['Rolex','Cartier','Chanel'], bmin:10000, bmax:80000, stage:'active' },
    { id:'c-3', fn:'Mohammed', ln:'Al-Habsi', co:'Gulf Luxury Group', ph:'+973 3401 8800', vip:3, prefs:['Patek Philippe','Richard Mille','Hermes'], bmin:100000, bmax:1000000, stage:'active' },
    { id:'c-4', fn:'Sara', ln:'Al-Dosari', ph:'+973 3600 1122', vip:1, prefs:['Chanel','Hermes','Cartier','Van Cleef & Arpels'], bmin:5000, bmax:60000, stage:'qualified' },
    { id:'c-5', fn:'Khalid', ln:'Bin Rashid', co:'Rashid Investments', ph:'+973 3777 9900', vip:2, prefs:['Audemars Piguet','Rolex','Richard Mille'], bmin:40000, bmax:200000, stage:'lead' },
    { id:'c-6', fn:'Noura', ln:'Al-Mannai', ph:'+973 3200 5500', vip:1, prefs:['Hermes','Louis Vuitton','Chanel'], bmin:8000, bmax:70000, stage:'active' },
  ];

  const cStmt = database.prepare(
    `INSERT INTO customers (id, branch_id, first_name, last_name, company, phone, whatsapp, country, language,
      budget_min, budget_max, vip_level, preferences, customer_type, sales_stage, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', ?, ?, ?, ?, ?, 'BH', 'en', ?, ?, ?, ?, 'collector', ?, ?, ?, 'user-owner')`
  );
  for (const c of customers) {
    cStmt.run([
      c.id, c.fn, c.ln, c.co || null, c.ph, c.wa || null,
      c.bmin, c.bmax, c.vip, JSON.stringify(c.prefs), c.stage,
      now, now,
    ]);
  }
  cStmt.free();

  // ── Demo offers ──
  // OFF-2026-00001: c-1, p-1 (Rolex Submariner 45500, margin) + p-5 (Cartier Love 8500, standard)
  const off1Id = uuid();
  // Margin: VAT = margin * rate/(100+rate) — tax-inclusive
  const off1Line1Margin = 45500 - 38200; // 7300
  const off1Line1Vat = Math.round(off1Line1Margin * 10 / 110 * 1000) / 1000; // 663.636
  // Standard: VAT = price * rate/100 — tax-exclusive (added on top)
  const off1Line2Vat = Math.round(8500 * 0.10 * 1000) / 1000; // 850
  const off1Subtotal = 45500 + 8500; // 54000
  const off1VatAmount = off1Line1Vat + off1Line2Vat;
  // Margin line: gross = sale price (no VAT on top). Standard line: gross = sale + VAT
  const off1Total = 45500 + (8500 + off1Line2Vat); // margin stays at price, standard gets VAT added
  database.run(
    `INSERT INTO offers (id, branch_id, offer_number, customer_id, status, valid_until, currency, subtotal, vat_rate, vat_amount, total, tax_scheme, sent_at, follow_up_at, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', 'OFF-2026-00001', 'c-1', 'sent', ?, 'BHD', ?, 10, ?, ?, 'mixed', ?, ?, ?, ?, 'user-owner')`,
    [off1Id, new Date(Date.now() + 14 * 86400000).toISOString(), off1Subtotal, off1VatAmount, off1Total, now, new Date(Date.now() + 3 * 86400000).toISOString(), now, now]
  );
  database.run(
    `INSERT INTO offer_lines (id, offer_id, product_id, unit_price, vat_rate, tax_scheme, line_total, position)
     VALUES (?, ?, 'p-1', 45500, 10, 'MARGIN', 45500, 1)`,
    [uuid(), off1Id]
  );
  database.run(
    `INSERT INTO offer_lines (id, offer_id, product_id, unit_price, vat_rate, tax_scheme, line_total, position)
     VALUES (?, ?, 'p-5', 8500, 10, 'VAT_10', ?, 2)`,
    [uuid(), off1Id, 8500 + off1Line2Vat]
  );

  // OFF-2026-00002: c-3, p-2 (Patek Nautilus 285000, margin)
  const off2Id = uuid();
  const off2Margin = 285000 - 243000; // 42000
  const off2Vat = Math.round(off2Margin * 10 / 110 * 1000) / 1000; // 3818.182
  const off2Subtotal = 285000;
  const off2Total = 285000; // margin: gross = sale price (VAT included)
  database.run(
    `INSERT INTO offers (id, branch_id, offer_number, customer_id, status, valid_until, currency, subtotal, vat_rate, vat_amount, total, tax_scheme, sent_at, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', 'OFF-2026-00002', 'c-3', 'accepted', ?, 'BHD', ?, 10, ?, ?, 'MARGIN', ?, ?, ?, 'user-owner')`,
    [off2Id, new Date(Date.now() + 14 * 86400000).toISOString(), off2Subtotal, off2Vat, off2Total, now, now, now]
  );
  database.run(
    `INSERT INTO offer_lines (id, offer_id, product_id, unit_price, vat_rate, tax_scheme, line_total, position)
     VALUES (?, ?, 'p-2', 285000, 10, 'MARGIN', 285000, 1)`,
    [uuid(), off2Id]
  );

  // ── Demo invoice ──
  // INV-2026-00001: from OFF-2026-00002, c-3, p-2 (margin scheme)
  const inv1Id = uuid();
  const inv1Net = 285000;
  const inv1Vat = off2Vat; // 3818.182
  const inv1Gross = 285000; // margin: gross = sale price
  const inv1Margin = 285000 - 243000; // 42000
  database.run(
    `INSERT INTO invoices (id, branch_id, invoice_number, offer_id, customer_id, status, currency, net_amount, vat_rate_snapshot, vat_amount, gross_amount, tax_scheme_snapshot, purchase_price_snapshot, sale_price_snapshot, margin_snapshot, paid_amount, issued_at, due_at, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', 'INV-2026-00001', ?, 'c-3', 'issued', 'BHD', ?, 10, ?, ?, 'MARGIN', 243000, 285000, ?, 0, ?, ?, ?, ?, 'user-owner')`,
    [inv1Id, off2Id, inv1Net, inv1Vat, inv1Gross, inv1Margin, now, new Date(Date.now() + 30 * 86400000).toISOString(), now, now]
  );
  database.run(
    `INSERT INTO invoice_lines (id, invoice_id, product_id, description, unit_price, purchase_price_snapshot, vat_rate, tax_scheme, vat_amount, line_total, position)
     VALUES (?, ?, 'p-2', 'Patek Philippe Nautilus 5711/1A', 285000, 243000, 10, 'MARGIN', ?, 285000, 1)`,
    [uuid(), inv1Id, inv1Vat]
  );

  // ── Demo repairs ──
  // REP-2026-00001: c-2, external item (Rolex Datejust), in_progress
  database.run(
    `INSERT INTO repairs (id, branch_id, repair_number, customer_id, item_brand, item_model, issue_description, repair_type, status, received_at, diagnosed_at, started_at, voucher_code, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', 'REP-2026-00001', 'c-2', 'Rolex', 'Datejust', 'Crown not screwing down properly', 'internal', 'in_progress', ?, ?, ?, 'REP8A3F2', ?, ?, 'user-owner')`,
    [uuid(), now, now, now, now, now]
  );

  // REP-2026-00002: c-6, product p-9 (Chanel Classic Flap), received
  database.run(
    `INSERT INTO repairs (id, branch_id, repair_number, customer_id, product_id, item_brand, item_model, issue_description, repair_type, status, received_at, voucher_code, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', 'REP-2026-00002', 'c-6', 'p-9', 'Chanel', 'Classic Flap Medium', 'Broken chain link', 'external', 'received', ?, 'REPB7C41', ?, ?, 'user-owner')`,
    [uuid(), now, now, now]
  );

  // ── Demo order ──
  // ORD-2026-00001: c-5, Patek Aquanaut, pending (deposit erhalten = payment partial, order pending)
  database.run(
    `INSERT INTO orders (id, branch_id, order_number, customer_id, requested_brand, requested_model, agreed_price, deposit_amount, deposit_paid, deposit_date, remaining_amount, status, created_at, updated_at, created_by)
     VALUES (?, 'branch-main', 'ORD-2026-00001', 'c-5', 'Patek Philippe', 'Aquanaut', 95000, 20000, 1, ?, 75000, 'pending', ?, ?, 'user-owner')`,
    [uuid(), now, now, now]
  );

  // ── Demo tasks ──
  // Task 1: Follow up on sent offer OFF-2026-00001
  database.run(
    `INSERT INTO tasks (id, branch_id, title, description, type, priority, due_at, linked_entity_type, linked_entity_id, assigned_to, status, auto_generated, created_at, created_by)
     VALUES (?, 'branch-main', 'Follow up on sent offer', 'Follow up with Ahmed Al-Khalifa on offer OFF-2026-00001', 'follow_up', 'medium', ?, 'offer', ?, 'user-owner', 'open', 0, ?, 'user-owner')`,
    [uuid(), new Date(Date.now() + 3 * 86400000).toISOString(), off1Id, now]
  );

  // Task 2: Create invoice for accepted offer OFF-2026-00002
  database.run(
    `INSERT INTO tasks (id, branch_id, title, description, type, priority, due_at, linked_entity_type, linked_entity_id, assigned_to, status, auto_generated, created_at, created_by)
     VALUES (?, 'branch-main', 'Create invoice for accepted offer', 'Offer OFF-2026-00002 from Mohammed Al-Habsi has been accepted. Create invoice.', 'general', 'high', ?, 'offer', ?, 'user-owner', 'open', 0, ?, 'user-owner')`,
    [uuid(), new Date(Date.now() + 1 * 86400000).toISOString(), off2Id, now]
  );

  // Task 3: Diagnose repair REP-2026-00002
  const rep2Id = database.exec(`SELECT id FROM repairs WHERE repair_number = 'REP-2026-00002'`);
  const rep2IdVal = rep2Id[0]?.values[0]?.[0] as string;
  database.run(
    `INSERT INTO tasks (id, branch_id, title, description, type, priority, due_at, linked_entity_type, linked_entity_id, assigned_to, status, auto_generated, created_at, created_by)
     VALUES (?, 'branch-main', 'Diagnose repair', 'Diagnose broken chain link on Chanel Classic Flap for Noura Al-Mannai (REP-2026-00002)', 'review', 'medium', ?, 'repair', ?, 'user-owner', 'open', 0, ?, 'user-owner')`,
    [uuid(), new Date(Date.now() + 2 * 86400000).toISOString(), rep2IdVal, now]
  );

  saveDatabase();
}

// ── Persistence-Mutex ─────────────────────────────────────────
//
// Vorher: jede Mutation rief saveDatabase() *ohne* await auf → mehrere
// fs.writeFile Aufrufe schrieben gleichzeitig in dieselbe Datei. Reihenfolge
// ist OS-abhaengig: ein langsamer alter Snapshot konnte einen frischen
// ueberschreiben → User sah seine Aenderung nach Restart wieder verschwinden.
// Auch der Mobile-Sync-Pull konnte so mit einem stale in-memory Schnappschuss
// ueberschrieben werden.
//
// Jetzt: parallele saveDatabase()-Aufrufe werden koalesziert. Es laeuft
// IMMER nur ein writeFile gleichzeitig. Setzt jemand "dirty" waehrend ein
// Save laeuft, dreht die Schleife eine weitere Runde — am Ende ist garantiert
// der allerletzte In-Memory-State auf der Platte.
//
// D2: Das Coalescing steckt jetzt im wiederverwendbaren, headless testbaren
// createSaveCoalescer(). persistDb schreibt atomar (Temp→verify→rename) mit Stale-Guard.
// Persist-Fehler werden NICHT mehr still verschluckt: onError loggt sie (nur Meldung, kein
// Puffer), getLastSaveError() macht sie abfragbar, flushDatabase() wirft sie nach außen.
const saver = createSaveCoalescer({
  snapshot: () => getDatabase().export(),
  // CENTRAL-C3A: Hier — und NUR hier — wird die Geschäftsdatenbank geschrieben. Also ist das auch
  // die einzige Stelle, an der sich ehrlich sagen lässt, ob der Speicher der Platte etwas schuldet.
  // Vorher wusste das nur der Fernauftrag (er wartete auf sein eigenes Speichern); ein lokaler
  // Vorgang, dessen Save nach dem COMMIT scheiterte, wurde nur geloggt — die Sperre unten hätte
  // nie ausgelöst. Jetzt setzt JEDER fehlgeschlagene Persist die Schuld und jeder gelungene löscht sie.
  persist: async (data) => { await persistDb(data); noteDurableWrite(); },
  // R5B FINAL — gemessen: der Speicherdurchlauf zog sein Abbild (`db.export()`) auch dann, wenn
  // inzwischen eine Transaktion offen war — etwa weil ein Speichern von VOR der Transaktion noch
  // lief, als ein Fernauftrag sein BEGIN setzte. `export()` beendet die offene sql.js-Transaktion
  // STILL: alles danach lief ohne Klammer, das spätere ROLLBACK ging ins Leere, und ein Artikel
  // blieb ohne seine Kommission stehen. Also: in einer offenen Transaktion wird NIE exportiert.
  // Der Stand bleibt „schmutzig" und wird nach dem äußeren COMMIT geschrieben (dort ist ein
  // Speichern ohnehin vorgemerkt); nach einem ROLLBACK schreibt ihn der nächste Speicherpunkt.
  // Owner 22.12.2026 — ebenso bei aktiver Transaktionssperre: ein schon vorgemerktes Speichern schriebe sonst eine
  // Teilwirkung auf die Platte. Der Stand bleibt „schmutzig"; ein Neustart lädt die letzte gute Datei.
  isReady: () => db !== null && !isTransactionActive() && !isTransactionUnhealthy(),
  onError: (err) => {
    markDurabilityDegraded(err instanceof Error ? err.message : String(err), new Date().toISOString());
    if (err instanceof StaleWriteError) {
      console.error(
        '[DB] STALE-WRITE: neuerer/fremder Disk-Stand erkannt — Save verweigert, KEIN Overwrite.',
        { baseline: err.baseline, current: err.current }
      );
    } else {
      console.error(
        '[DB] save failed, will retry on next save:',
        err instanceof Error ? err.message : String(err)
      );
    }
  },
  // Stale-Konflikt ist kein transienter Retry: nicht weiter drehen, nicht clobbern.
  isFatal: (err) => err instanceof StaleWriteError,
});

export function saveDatabase(): Promise<void> {
  if (!db) return Promise.resolve();
  // MULTI-BRANCH Stufe 4 — Nur-Lesen: Schreiben ist gesperrt, also gibt es nie etwas zu speichern.
  if (isFilialansicht()) return Promise.resolve();
  // CENTRAL-C3A: Nach einem gescheiterten ROLLBACK ist die Transaktion noch offen — und `export()`
  // beendet sie in sql.js STILL. Ein Speichern wuerde hier also nicht retten, sondern die Spur
  // verwischen: geschrieben wuerde der Stand VOR der Transaktion, waehrend der Aufrufer glaubt,
  // seine Transaktion laufe noch. Also gar nicht erst speichern.
  if (isTransactionUnhealthy()) {
    console.error('[DB] refusing to save: unresolved transaction, restart required');
    return Promise.resolve();
  }
  // Ambient-Transaktion aktiv → NIEMALS db.export() ausführen: das beendet in sql.js
  // die offene SQL-Transaktion und macht den späteren COMMIT unmöglich. Stattdessen den
  // Save aufschieben — commitLedgerTransaction persistiert nach dem äußeren COMMIT genau
  // einmal (consumePendingSave). Bei ROLLBACK wird der pending Save verworfen.
  if (isTransactionActive()) {
    markSavePending();
    return Promise.resolve();
  }
  // saveDatabase() rejectet bewusst NIE (241 Fire-and-Forget-Aufrufer würden sonst
  // Unhandled-Rejections erzeugen) — Fehler laufen über onError/getLastSaveError/flushDatabase.
  return saver.requestSave();
}

// M2 — Awaitbare DURABLE Save-Barriere fuer den Sync-Pull.
// Resolved GENAU DANN, wenn der aktuelle In-Memory-Voll-Stand dauerhaft auf die aktive
// DB-Datei geschrieben wurde; WIRFT bei jedem Persist-Fehler (Stale-Konflikt oder transient).
// Im Gegensatz zu saveDatabase() (fire-and-forget, rejectet NIE) reicht sie den Fehler
// weiter — damit pullChanges den Sync-Cursor NICHT vorrueckt, wenn der Write scheiterte
// (M1-Root-Cause: Cursor-Advance vor bestaetigtem Disk-Write → permanenter Item-Verlust).
export async function saveDatabaseDurably(): Promise<void> {
  if (!db) return;
  if (isFilialansicht()) return;
  // Dieselbe Sperre wie oben, hier aber laut: wer auf ein durables Speichern wartet, darf kein
  // stilles „ist gespeichert" bekommen. Der Tiefenzaehler unten hilft hier nicht — nach einem
  // gescheiterten ROLLBACK ist er zurueckgesetzt, waehrend sql.js die Transaktion noch haelt.
  assertTransactionHealthy();
  if (isTransactionActive()) {
    // Durability laesst sich in einer offenen Ambient-Tx nicht synchron garantieren
    // (db.export() wuerde die Tx beenden). Der Sync-Pull laeuft NIE in einer Tx; ein
    // Aufruf hier waere ein Programmierfehler → laut scheitern statt still Verlust riskieren.
    throw new Error('saveDatabaseDurably darf nicht innerhalb einer aktiven Transaktion aufgerufen werden');
  }
  await saver.requestSave();        // kick + drain: persistiert den aktuellen Voll-Stand
  const err = saver.getLastError(); // Coalescer resolved auch bei Fehler → hier pruefen
  if (err) throw err instanceof Error ? err : new Error(String(err));
  // R5B FINAL — hat inzwischen eine Transaktion begonnen, hat der Durchlauf NICHT geschrieben
  // (siehe `isReady`). Dann darf hier auch kein „ist durabel" herauskommen.
  if (saver.isDirty()) throw new Error('the durable save was deferred by an open transaction');
}

/**
 * CENTRAL-C3C — ein Zwischenspeicherpunkt, der weiß, wem die Dauerhaftigkeit gerade gehört.
 *
 * Der Produktweg speichert absichtlich MITTENDRIN: erst die Produktzeile durabel, dann die Medien.
 * Stürzt der Rechner dazwischen ab, findet die Wiederholung ein echtes Produkt und vervollständigt
 * seine Bilder — statt ein zweites anzulegen. Das ist ein guter Vertrag, und er bleibt.
 *
 * Läuft derselbe Weg aber INNERHALB eines Fernauftrags, gehört die Dauerhaftigkeit der äußeren
 * Klammer: dort wird einmal committet und einmal geschrieben, und vorher ist NICHTS durabel.
 * Ein Zwischenspeichern wäre hier nicht nur sinnlos, sondern unmöglich — `db.export()` beendet
 * eine offene sql.js-Transaktion, und `saveDatabaseDurably()` weist es deshalb hart ab.
 *
 * Also entscheidet der Weg selbst, wer speichert. Die harte Sperre in `saveDatabaseDurably()`
 * bleibt unangetastet: ein NEUER, unbedachter Persist-Aufruf aus einer offenen Transaktion fällt
 * weiterhin auf — nur die zwei Stellen, die es besser wissen müssen, fragen hier.
 */
export async function durableCheckpoint(): Promise<void> {
  if (isTransactionActive()) return; // die äußere Klammer schreibt am Ende genau einmal
  await saveDatabaseDurably();
}

// CENTRAL-C3A — die Sperren gegen ein ungeschriebenes Abbild (Warteschlange, Fernlesevorgänge)
// brauchen einen Speicherweg, aber nicht dieses Modul: sie bekommen ihn hier einmal gereicht.
// Andersherum zöge jeder Test der Warteschlange sql.js und die WASM-Datei nach.
setDurableSaver(saveDatabaseDurably);

// D2: Letzter Persist-Fehler (Stale-Konflikt oder transient) für Diagnose/UI. null = alles ok.
export function getLastSaveError(): unknown {
  return saver.getLastError();
}

// POST-PARITY R7B PP-12 — die Größe der Datei, wie sie zuletzt geladen oder geschrieben wurde (0 =
// unbekannt). Kostet nichts (kein Export, kein Dateizugriff): die Fristen beim Beenden rechnen damit.
export function getLastPersistedDbBytes(): number {
  return lastKnownDiskSig?.size ?? 0;
}

// Wartet bis alle pending writes durch sind. MUSS vor App-Quit awaited werden, sonst killt
// der OS den Prozess waehrend ein writeFile noch laeuft. Wirft den letzten Persist-Fehler,
// damit der Quit-Handler ihn beobachten/loggen kann (App.tsx fängt ihn im Promise.race).
export async function flushDatabase(): Promise<void> {
  await saver.flush(10);
}

// MOBILE-04B2A12-U1 — durable flush + CLOSE the frontend DB for an atomic restore. After the Rust host
// swaps `lataif.db` on disk, no JS save may fire again (it would clobber the restored file with the stale
// in-memory DB before the relaunch). So: durably persist any pending state, then close the in-memory DB
// under the exclusive-swap gate (drains active leases, blocks new ones); with `db === null` the save
// coalescer's `isReady()` is false, so every later save no-ops until the controlled relaunch reloads the
// restored file. Throws (fail-closed) if a durable save is impossible (active tx / persist error).
export async function flushAndCloseForRestore(): Promise<void> {
  await saveDatabaseDurably(); // durable persist first — throws on active tx / persist failure
  await dbLifecycle.runExclusiveSwap(async () => {
    if (db) { db.close(); db = null; }
  });
}

// Synchroner Flush fuer Browser beforeunload (localStorage.setItem blockiert).
// Nicht fuer Tauri verwenden — dort macht App.tsx einen async flushDatabase()
// im CloseRequested-Handler.
export function flushDatabaseSync(): void {
  if (!db || isTauri()) return;
  try {
    const data = db.export();
    persistDbSync(data);
  } catch (err) {
    console.error('[DB] flushDatabaseSync failed:', err);
  }
}

export function getDatabase(): Database {
  if (!db) throw new Error('Database not initialized');
  // CENTRAL-C3A — die Bremse sitzt an der Ausgabe, nicht in 28 Stores. Wer die Datenbank holt, um
  // zu schreiben, kommt hier vorbei; der Bootvorgang benutzt die lokale Variable `db` direkt und
  // legt sein Schema deshalb unbehelligt an. `installWriteGuard` gibt dieselbe Instanz zurück und
  // patcht sie nur beim ersten Mal.
  return installWriteGuard(db);
}

/**
 * MULTI-BRANCH Stufe 4 — die Datenbank einer anderen Filiale, nur im Speicher. Dieselben Migrationen wie beim
 * normalen Öffnen (damit die Oberfläche denselben Stand sieht), aber: kein Speichern, keine Medien-
 * Wiederherstellung, kein Seeding. Nur im Nur-Lesen-Prozess erlaubt.
 */
/** Was der Ladeweg auf einer Datenbank ausführt: SCHEMA + Migrationen (dieselbe Folge für Abzug und Referenz). */
function schemaUndMigrationen(d: Database): void {
  d.run(SCHEMA);
  runMigrations(d);
  migrateCategoriesToV2(d);
  migrateCategoriesToV3(d);
  migrateCategoryStonesV1(d);
}

export async function initDatabaseFromSnapshot(bytes: Uint8Array, opts: { abzugNeuer?: boolean } = {}): Promise<Database> {
  if (!isFilialansicht()) throw new Error('initDatabaseFromSnapshot: nur im Nur-Lesen-Modus');
  if (db) return db;
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const d = new SQL.Database(bytes);
  // MULTI-BRANCH Final Acceptance — Öffnen allein beweist nichts: das Schema der Datei, wie sie kam, gegen das, was
  // diese App selbst anlegt (frische Referenz), prüfen — vorher (Herkunft, neuere App) und nach den Migrationen.
  const original = schemaVon(d);
  const ref = new SQL.Database();
  let referenz;
  try { schemaUndMigrationen(ref); referenz = schemaVon(ref); } finally { ref.close(); }
  schemaUndMigrationen(d);
  const k = pruefeSchema(original, schemaVon(d), referenz, !!opts.abzugNeuer);
  if (!k.ok) { d.close(); throw kompatFehler(k); }
  backfillStockLots(d);
  reconcileProductQuantities(d);
  backfillConsumedProducts(d);
  sweepProductLeftovers(d);
  // Die Nur-Lesen-Sperre ZUERST: `installWriteGuard` patcht eine Instanz nur einmal, also bleibt sie, wenn
  // `getDatabase()` später die normale Bremse anlegen will.
  installWriteGuard(d, nurLesenSperre);
  // Sperre auch an den Nebeneingängen: exec() und prepare() mit INSERT/UPDATE/DELETE/REPLACE werfen.
  const rawExec = d.exec.bind(d);
  const rawPrepare = d.prepare.bind(d);
  d.exec = ((sql: string, params?: unknown) => { if (isDataMutation(sql)) nurLesenSperre(); return rawExec(sql, params as never); }) as typeof d.exec;
  d.prepare = ((sql: string) => { if (isDataMutation(sql)) nurLesenSperre(); return rawPrepare(sql); }) as typeof d.prepare;
  db = d;
  return db;
}

// ── MEDIA-04A-2B2-R3/R4 — DB-lifecycle lease + exclusive swap gate ─────
//
// Long-running app modules (currently: the media orchestrator) need to
// prove that the same sql.js instance they wrote to is the one that
// `saveDatabaseDurably()` will flush to disk. The coalescer resolves the
// snapshot lazily via `getDatabase().export()`, so a `db = new SQL.Database(...)`
// between the caller's guard and the actual export would silently persist a
// foreign DB.
//
// R4: the reader/writer serialisation lives in the pure, Node-testable
// `DbLifecycleController` (db-lifecycle.ts). A media operation takes a
// *shared* lease; reload/reset run an *exclusive* swap that (1) serialises
// against other swaps, (2) blocks new leases the instant it starts, (3)
// waits for active leases to drain, then (4) replaces `db` and bumps the
// epoch. Because a swap blocks new leases before it waits, a steady stream
// of leases cannot starve it; because leases wait while a swap is in
// progress, no new lease can overtake a swap. A lease that observes a
// drifted `db`/epoch (defence in depth) refuses its save with
// `DbLeaseInvalidatedError`.
import { DbLifecycleController, DbLeaseInvalidatedError } from './db-lifecycle';

export { DbLeaseInvalidatedError };

const dbLifecycle = new DbLifecycleController();

export interface DbLease {
  readonly db: Database;
  readonly epoch: number;
  /** Persist the pinned instance durably. Throws `DbLeaseInvalidatedError`
   *  if the module-level db or its epoch has drifted since the lease was
   *  taken, or the lease was already released. */
  saveDurably(): Promise<void>;
  /** Idempotent — safe to call in a finally block. */
  release(): void;
}

/** Take a lease on the current sql.js DB. Awaits any in-flight reload/reset
 *  swap so a new lease can never overtake one. Fails fast if the DB is not
 *  yet initialised. While the lease is held, reload/reset block on it. */
export async function acquireDbLease(): Promise<DbLease> {
  const lease = await dbLifecycle.acquireLease();
  if (!db) {
    lease.release();
    throw new Error('Database not initialized');
  }
  const leaseDb = db;
  const leaseEpoch = lease.epoch;
  let released = false;
  return {
    get db() {
      return leaseDb;
    },
    get epoch() {
      return leaseEpoch;
    },
    async saveDurably() {
      if (released) throw new DbLeaseInvalidatedError('lease released');
      if (db !== leaseDb || dbLifecycle.currentEpoch() !== leaseEpoch) {
        // Belt-and-braces: the exclusive gate should already prevent this
        // while the lease is live, but if a code path ever bypasses it the
        // mismatch is caught here BEFORE the coalescer snapshots the wrong
        // instance.
        throw new DbLeaseInvalidatedError('db instance drifted mid-lease');
      }
      // CENTRAL-C3C: derselbe Punkt, aber ambient-bewusst — innerhalb einer aeusseren Klammer
      // besitzt DIESE die Dauerhaftigkeit, und ein Zwischen-Abbild waere hier toedlich.
      await durableCheckpoint();
    },
    release() {
      if (released) return;
      released = true;
      lease.release();
    },
  };
}

/** How many leases are currently held. Exposed for diagnostics/tests only. */
export function activeDbLeaseCount(): number {
  return dbLifecycle.activeLeaseCount();
}

/** Current DB lifecycle epoch (bumped on every reload/reset swap). Exposed
 *  for tests to prove monotonic progression. */
export function currentDbEpoch(): number {
  return dbLifecycle.currentEpoch();
}

// Diagnostic: re-read the DB file from disk into memory. Returns false if file absent.
export async function reloadDbFromDisk(): Promise<boolean> {
  let ok = false;
  // R4: exclusive swap — serialised against other swaps, blocks new leases,
  // waits for active leases to drain. Epoch bumps only on an actual swap.
  await dbLifecycle.runExclusiveSwap(async () => {
    const SQL = await initSqlJs({ locateFile: () => wasmUrl });
    const saved = await loadSavedDb();
    // CENTRAL-C6-P1 — nur ECHTE Bytes rechtfertigen einen Tausch. Eine fehlende Datei war schon
    // immer ein Nichts-tun; eine unlesbare ist es jetzt auch, statt weiter unten aufzuschlagen.
    if (saved.kind !== 'bytes') return; // kein Beweis, kein Tausch, keine neue Epoche
    if (db) { db.close(); db = null; }
    db = new SQL.Database(saved.data);
    db.run(SCHEMA);
    runMigrations(db);
    // STONES — dieselbe Folge wie an jedem Startweg: runMigrations setzt die Merkmale von Gold-Diamond (ohne die
    // Steinliste), erst diese Migration legt `stones` wieder an. Ohne sie fehlte die Steinliste nach dem Neuladen (das
    // Onboarding lädt die Datei zur Prüfung neu) bis zum nächsten Start — keine Steine, kein Diamond Weight am Desktop.
    migrateCategoryStonesV1(db);
    dbLifecycle.bumpEpoch();
    ok = true;
  });
  // New epoch after a real reload → re-arm startup recovery (fire-and-forget).
  if (ok) void triggerStartupMediaRecoverySafe();
  return ok;
}

/**
 * VERIFY-BEFORE-SWAP (Verdichten) — eine unabhängige In-Memory-Datenbank aus diesen Bytes. Die Fabrik wird vorab
 * (asynchron) geholt, damit der Tausch selbst synchron bleiben kann.
 */
export async function databaseCopyOpener(): Promise<(bytes: Uint8Array) => Database> {
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  return (bytes: Uint8Array) => new SQL.Database(bytes);
}

/**
 * VERIFY-BEFORE-SWAP (Verdichten) — die geladene Datenbank exklusiv ersetzen. `build` läuft SYNCHRON im exklusiven
 * Abschnitt (keine Lease, kein anderer Tausch, kein `await` zwischen Kopie, Prüfung und Tausch — also kann kein Schreiben
 * dazwischen kommen und mit dem Tausch verloren gehen). Wirft `build`, bleibt die geladene Datenbank, wie sie war.
 * Danach ist die neue Instanz die geladene (neue Epoche); die alte wird geschlossen. Speichern ist Sache des Aufrufers.
 */
export async function replaceLiveDatabase(build: (live: Database) => Database): Promise<void> {
  await dbLifecycle.runExclusiveSwap(async () => {
    if (!db) throw new Error('Database not initialized');
    const next = build(db);
    if (next === db) return;
    const old = db;
    db = next;
    try { old.close(); } catch { /* schon zu */ }
    dbLifecycle.bumpEpoch();
  });
}

export async function resetDatabase(): Promise<void> {
  // R4: same exclusive-swap gate as reload — no destructive swap while an
  // ingest holds a lease, and reset serialises against a concurrent reload.
  await dbLifecycle.runExclusiveSwap(async () => {
    if (isTauri()) {
      try {
        const fs = await getTauriFs();
        const path = await getDbFilePath();
        await fs.remove(path).catch(() => {});
      } catch { /* */ }
    }
    localStorage.removeItem(STORAGE_KEY);
    lastKnownDiskSig = null; // D2: Datei entfernt → Baseline verwerfen, sonst sähe der nächste
    //                          (frische) Save die neu erzeugte Datei als „stale" an.
    lastTmpPath = null;
    if (db) { db.close(); db = null; }
    dbLifecycle.bumpEpoch();
  });
}
