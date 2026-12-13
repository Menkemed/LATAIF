#[cfg(windows)]
mod printing;
// MEDIA-04A-1 — isolated guarded image storage core. Compiled and unit-tested,
// but deliberately not yet wired to any command/UI/DB (see src/media/mod.rs).
mod data_root;
/// DATA-ROOT-I1 / B2 — the boot-time move engine (copy → verify → locator switch).
mod data_root_move;
// DATA-ROOT-B1b — einen bestehenden Datenort pruefen und uebernehmen.
mod data_root_adopt;
// CENTRAL-C1 — Netzanfrage -> Primary-Renderer -> Antwort, mit Lebenszyklus-Vertrag.
mod bridge;
mod media;
mod sync;
// INSTANCE-LOCK — höchstens ein LATAIF-Prozess je Anwendung und Benutzer (schließt die Lücke des Plugins).
mod instance_lock;
// MULTI-BRANCH READ-ONLY Stufe 0 — zweiter Startmodus `--filialansicht` (eigener Prozess, eigene Kennung).
mod filialansicht;
mod filialabzug;
mod filialabzug_dienst;
mod maintenance;
mod maintenance_lock;

/// Hält die Sperre für die ganze Lebensdauer des Prozesses (Windows gibt sie beim Prozessende frei).
struct InstanceLockState(#[allow(dead_code)] instance_lock::InstanceLock);
/// P1-WARTUNG — `LATAIF-AKTIV.lock` im Datenordner, exklusiv gehalten bis zum Prozessende.
struct DataRootLockState(#[allow(dead_code)] instance_lock::InstanceLock);

// MOBILE-04B2A5-H1 — test-only surface for the isolated E2E seed/verify tool. Compiled out entirely
// unless the `e2e` feature is enabled (only the e2e example/harness turns it on); production builds
// never expose these internals.
// SINGLE-PC-STORAGE-I2A §4 — a build marker the E2E harness can find in the BINARY.
//
// The confirmed hazard: a plain `cargo build` overwrites `target/debug/lataif.exe` with a
// PRODUCTION-identity binary, and every suite would then launch an app that opens the production
// AppData. Reading the suite's source cannot catch that — the source is fine, the artefact is not.
// So the harness inspects the artefact, and this is the one string that exists if and only if the
// `e2e` feature was on. `#[used]` keeps the linker from dropping a static nothing references.
#[cfg(feature = "e2e")]
#[used]
static E2E_BUILD_MARKER: [u8; 26] = *b"LATAIF_E2E_BUILD_MARKER_V1";

#[cfg(feature = "e2e")]
pub mod e2e_support {
    pub use crate::sync::credentials::{provision_owner, PROVISION_CONFIRMATION};
    pub use crate::sync::db::init_database;
    // DATA-ROOT-B1a — die kanonische Erstlauf-Primitive, damit der Testvorbereiter GENAU das
    // aufruft, was auch der Knopf in der Oberflaeche aufruft. Kein zweiter Bootstrap.
    pub use crate::data_root::setup_new_installation;
    // MOBILE-04B2A8-I3 — test-only Primary provisioning for the live ingress→worker smoke. These are the
    // REAL production primitives (owner authorization + the owner-authorized primary transition + the
    // install-id loader) exposed for the e2e seeder; the adoption CONTRACT is unchanged (an Unconfigured
    // install may still only become Primary via a verified owner). Never compiled into a release build.
    pub use crate::sync::install_id::load_or_create as load_install_id;
    pub use crate::sync::primary::{authorize_owner, configure_as_owner, Mode};
    // MEDIA-04B2A12-I2 — the REAL backup snapshot host, exposed for the isolated snapshot smoke.
    pub use crate::media::backup::{
        collect_selection_from_db, snapshot as create_backup_snapshot, BackupManifest, MediaSelection,
        SnapshotInput,
    };
    // MEDIA-04B2A12-R1/R3 — the REAL atomic restore host + crash injection + boot recovery, exposed for
    // the isolated restore + live-crash-restart smokes.
    pub use crate::media::restore::{
        restore as restore_snapshot, restore_crashing, validate_snapshot, CrashAt, RestoreInput,
    };
    pub use crate::media::restore_recovery::recover as boot_recover;
    // MOBILE-04B2A14-I1 — safe temporary staging GC: dry-run analysis (also production) + the test/e2e-only
    // real deletion, exposed for the isolated GC smoke.
    pub use crate::media::staging_gc::{
        analyze as staging_gc_analyze, analyze_with_blobs as staging_gc_analyze_blobs,
        apply as staging_gc_apply, apply_with_blobs as staging_gc_apply_blobs,
    };
}

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::Manager;

/// DATA-ROOT-B1a — der Zustand eines Starts, der noch keine Antwort hat.
///
/// Er existiert nur, solange das Kontrollverzeichnis leer ist. Sein Vorhandensein IST die Aussage
/// "hier laeuft nichts": es gibt in diesem Prozess keinen `AppHandleState`, also auch keine
/// Datenbank, keinen Server und keinen Worker, die ein Kommando aus Versehen benutzen koennte.
struct FirstRunState {
    /// Das identifikator-eigene AppData-Verzeichnis — der Ort des Locators, sonst nichts.
    control_dir: std::path::PathBuf,
    /// Ein Klick, eine Installation. Zwei schnelle Klicks duerfen nicht zwei Wurzeln anlegen.
    busy: AtomicBool,
}

struct AppHandleState {
    server: Arc<sync::SyncServer>,
    // MEDIA-04A-2A-R2 — the single, process-shared media ingest service.
    // Every #[tauri::command] handler clones this Arc, so all commands share
    // the same identity_locks registry and the per-(scope, id) serialisation
    // contract actually holds across concurrent handler invocations.
    media_ingest: Arc<media::ingest::MediaIngestService>,
    // MOBILE-04B2A2 — the controlled staging root the (future) upload path writes into and the
    // internal claim/handoff commands read verified bytes from. Never a client-supplied path.
    mobile_staging_root: std::path::PathBuf,
    // DATA-ROOT-I1 — the resolved, validated data root. Resolved exactly once in `setup()`, before
    // any database, media file or recovery step is touched, and shared from here. Nothing in the
    // process may re-derive it.
    data_root: data_root::DataRoot,
}

/// The active data root, for the handlers that only receive an `AppHandle`.
///
/// Every one of these used to call `app_handle.path().app_data_dir()` for itself. That was correct
/// only while "the data" and "AppData" were the same thing by definition; the moment the root is
/// configurable, a handler that resolves its own path is a second answer — and a backup, a GC or a
/// restore aimed at the wrong directory is not a cosmetic bug.
fn data_root_of(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.try_state::<AppHandleState>()
        .map(|s| s.data_root.path().to_path_buf())
        .ok_or_else(|| "DATA_ROOT_NOT_INITIALISED".to_string())
}

/// Tell the owner, in a window they cannot miss, why the app is refusing to start. `setup` failing
/// only writes to a console nobody sees, and "it opens and the data is gone" is precisely the
/// impression this slice exists to avoid giving.
fn show_fatal_data_root_error(message: &str) {
    show_fatal_box("LATAIF — data location", message);
}

/// TEST-ISOLATION (Vorfall 07.11.2026) — NUR im Automations-Build. Eine Test-App darf ihre Daten ausschließlich aus
/// ihrem eigenen Kontrollverzeichnis oder aus dem System-Temp lesen. Ein eingeschleppter Datenort-Zeiger (z. B. aus
/// einer Produktionssicherung kopiert) zeigte am 07.11. auf `E:\LATAIF\Data`, und die Test-App migrierte die
/// Produktionsdatenbank. Diese Prüfung läuft auf dem TATSÄCHLICH aufgelösten Datenort, BEVOR irgendeine Datei
/// geöffnet, aufgeräumt oder geschrieben wird; jede Abweichung beendet den Start.
#[cfg(feature = "e2e")]
fn e2e_assert_isolated_data_root(root: &std::path::Path, control_dir: &std::path::Path) -> Result<(), String> {
    use std::path::{Path, PathBuf};
    // Vergleich als normalisierter Text: Kleinbuchstaben, Backslash, ohne `\\?\`-Präfix und ohne Schlussstrich.
    let norm = |p: &Path| -> String {
        let s = p.to_string_lossy().replace('/', "\\").to_lowercase();
        s.trim_start_matches(r"\\?\").trim_end_matches('\\').to_string()
    };
    let canon = |p: &Path| -> PathBuf { std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()) };
    let mut basen: Vec<PathBuf> = vec![control_dir.to_path_buf(), std::env::temp_dir()];
    // Das echte System-Temp: Die Läufe biegen TEMP/TMP auf einen Unterordner um, ihre Zielordner liegen aber im
    // Temp des Testtreibers (z. B. data-root-move).
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        basen.push(Path::new(&local).join("Temp"));
    }
    let mut erlaubt: Vec<String> = Vec::new();
    for b in &basen {
        erlaubt.push(norm(b));
        erlaubt.push(norm(&canon(b)));
    }
    let innen = |s: &str| erlaubt.iter().any(|b| !b.is_empty() && (s == b || s.starts_with(&format!("{b}\\"))));
    let verweigert = |was: &str| Err(format!(
        "E2E ISOLATION: the automation build refuses the data location {was} — it is neither inside its own test \
         folder ({}) nor inside the temp directory. Nothing was opened.",
        control_dir.display()
    ));
    // 1) Rein als Text — ein fremder Ort wird dabei nicht einmal berührt.
    let roh = norm(root);
    if !innen(&roh) {
        return verweigert(&root.display().to_string());
    }
    // 2) Erst jetzt aufgelöst (Verknüpfung/Junction im Testordner, die nach außen zeigt).
    let echt = norm(&canon(root));
    if !innen(&echt) {
        return verweigert(&echt);
    }
    Ok(())
}

/// INSTANCE-LOCK — die Meldung an eine zweite Kopie, bevor sie sich beendet.
const ALREADY_RUNNING_MESSAGE: &str = "LATAIF is already running on this computer.\n\n\
Please use the LATAIF window that is already open (check the taskbar).\n\n\
A second copy is not started, because two copies would overwrite each other's work.";

/// INSTANCE-LOCK — die Sperre ließ sich technisch nicht einrichten: kein Start, und das deutlich.
fn lock_setup_failed_message(detail: &str) -> String {
    format!(
        "LATAIF could not set up its start-up safety lock, so it does not open your data.\n\n\
         Without this lock LATAIF cannot rule out that a second copy is writing the same data.\n\n\
         Please restart the computer and start LATAIF again. If this message comes back, contact support.\n\n\
         Details: {detail}"
    )
}

fn show_fatal_box(caption: &str, message: &str) {
    // The automation build refuses just as hard, but silently: a modal message box would keep the
    // process alive waiting for a click, and a test that hangs proves nothing about a refusal.
    #[cfg(all(windows, not(feature = "e2e")))]
    {
        use std::os::windows::ffi::OsStrExt;
        fn wide(s: &str) -> Vec<u16> {
            std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
        }
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, utype: u32) -> i32;
        }
        let text = wide(message);
        let caption = wide(caption);
        const MB_OK: u32 = 0x0000_0000;
        const MB_ICONERROR: u32 = 0x0000_0010;
        const MB_SETFOREGROUND: u32 = 0x0001_0000;
        unsafe {
            MessageBoxW(0, text.as_ptr(), caption.as_ptr(), MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
        }
    }
    #[cfg(not(all(windows, not(feature = "e2e"))))]
    {
        let _ = (caption, message);
    }
}

/// The identifier-scoped AppData directory — where the locator and the move intent live. NOT the
/// data root: during a move those two are exactly the things that differ.
fn locator_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// The exclusion, applied at every command that queues boot-time maintenance.
///
/// A move is an exclusive maintenance state in BOTH directions: the move refuses to start while a
/// backup/restore/GC intent is queued, and — this — nothing else may be queued while a move is. The
/// move does not carry the other operations' intents to the new root (they describe work against the
/// old one), so a backup queued after a move would be silently dropped at the switch and a restore
/// queued after a move would try to swap databases into a root that is about to stop being active.
fn reject_if_move_pending(app: &tauri::AppHandle) -> Result<(), String> {
    data_root_move::ensure_no_pending_move(&locator_dir(app)?)
}

/// DATA-ROOT-I1 / B2 — the app's own installation directory, so a target inside it can be refused.
/// Best-effort: an unresolvable exe path simply drops that one check rather than blocking the move.
fn app_install_dir() -> Option<std::path::PathBuf> {
    std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf()))
}

/// OWNER-gated PREFLIGHT for a data-root move. Validates a chosen target completely and returns the
/// plan the UI shows (sizes, free space, file count) — it copies nothing and schedules nothing, so
/// the owner can see the refusal reason before committing to anything.
#[tauri::command]
fn preflight_data_root_move(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    target: String,
) -> Result<data_root_move::MovePlan, String> {
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let backups = media::backup_location::resolve_root(state.data_root.path());
    data_root_move::preflight(&state.data_root, &target, &backups, app_install_dir().as_deref())
        .map_err(|e| e.code().to_string())
}

/// OWNER-gated SCHEDULE. Re-runs the preflight server-side (the renderer's plan is never trusted),
/// then durably records the intent. NOTHING is copied here: the move itself runs at the next boot,
/// with every database closed and no server bound — the caller's job is only to reach that boot via
/// the existing coordinated relaunch.
#[tauri::command]
fn schedule_data_root_move(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    target: String,
) -> Result<data_root_move::MovePlan, String> {
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let locator_dir = app_handle.path().app_data_dir().map_err(|e| e.to_string())?;
    let backups = media::backup_location::resolve_root(state.data_root.path());
    let plan = data_root_move::preflight(&state.data_root, &target, &backups, app_install_dir().as_deref())
        .map_err(|e| e.code().to_string())?;
    data_root_move::schedule(&locator_dir, &state.data_root, &plan).map_err(|e| e.code().to_string())?;
    Ok(plan)
}

/// Rollback for an aborted coordinated relaunch: drop a just-written move intent so a cancelled
/// schedule can never trigger a move at the next boot. Removes only a not-yet-executed intent.
#[tauri::command]
fn clear_pending_data_root_move(app_handle: tauri::AppHandle) -> Result<(), String> {
    let locator_dir = app_handle.path().app_data_dir().map_err(|e| e.to_string())?;
    // DATA-ROOT-B1a — dieses Kommando findet sein Verzeichnis selbst, also traegt es seinen Schutz
    // auch selbst: solange die Erstlauf-Frage offen ist, wird im Kontrollverzeichnis nichts
    // geloescht. Alle anderen schreibenden Kommandos haengen am `AppHandleState`, den es in diesem
    // Zustand gar nicht gibt — dieses hier ist das einzige, das ihn nicht braucht.
    if app_handle.try_state::<FirstRunState>().is_some() {
        return Err("DATA_ROOT_FIRST_RUN_UNDECIDED".to_string());
    }
    data_root_move::clear_intent(&locator_dir);
    Ok(())
}

/// Read-only: is a move scheduled? The UI uses it to keep a second move (or a second click) out.
#[tauri::command]
fn pending_data_root_move(app_handle: tauri::AppHandle) -> Result<Option<serde_json::Value>, String> {
    let locator_dir = app_handle.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(data_root_move::read_intent(&locator_dir).map(|i| {
        serde_json::json!({ "moveId": i.move_id, "phase": i.phase, "targetRoot": i.target_root })
    }))
}

/// Open the native folder picker is a renderer concern; this only exposes the CURRENT root so the
/// dialog can start somewhere sensible.
/// The runtime paths the renderer needs. The renderer resolves NOTHING itself — see
/// `src/core/runtime/runtime-paths.ts`. Read-only; no owner gate (a path is not a secret, and the
/// Settings display needs it before anyone has typed a password).
#[tauri::command]
fn get_runtime_paths(
    state: tauri::State<'_, AppHandleState>,
) -> Result<serde_json::Value, String> {
    let r = &state.data_root;
    Ok(serde_json::json!({
        "dataRoot": r.path().to_string_lossy(),
        "rootId": r.root_id(),
        "businessDb": r.business_db().to_string_lossy(),
        "syncServerDb": r.sync_server_db().to_string_lossy(),
        "mediaRoot": r.media_root().to_string_lossy(),
        "mobileStagingRoot": r.mobile_staging_root().to_string_lossy(),
        "openaiKey": r.openai_key().to_string_lossy(),
        // Separate SSOT on purpose: the owner may point backups at another drive entirely, and a
        // data-root change must never rewrite that choice.
        "backupsRoot": media::backup_location::resolve_root(r.path()).to_string_lossy(),
    }))
}

/// POST-PARITY R7C — der Ordner der offenen Speichervorgänge von PC2. Er gehört diesem RECHNER, nicht
/// dem Datenordner, und muss auch dort antworten, wo es keinen Geschäftsbestand gibt: PC2 legt
/// `AppHandleState` gar nicht an (`get_runtime_paths` scheitert dort mit „state not managed").
/// AI-OPT 1d — eine KI-Anfrage des Renderers im lokalen Zählwerk vermerken (nur Monatssumme, keine Inhalte).
#[tauri::command]
fn ai_usage_record(app: tauri::AppHandle, feature: String, model: String, input_tokens: u64, output_tokens: u64, reused: bool) -> Result<(), String> {
    let dir = data_root_of(&app)?;
    sync::ai_usage::record(&dir, &feature, &model, input_tokens, output_tokens, reused)
}

/// AI-OPT 1d — das Zählwerk lesen (klein: je Monat und Funktion/Modell eine Summe).
#[tauri::command]
fn ai_usage_get(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    Ok(sync::ai_usage::read(&data_root_of(&app)?))
}

/// Derselbe Ort wie seit R7C: `<AppLocalData>/pending-saves` — nur hier aufgelöst statt im Renderer.
#[tauri::command]
fn get_pending_saves_root(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("app local data dir: {e}"))?
        .join("pending-saves");
    Ok(dir.to_string_lossy().into_owned())
}

const SYNC_PORT: u16 = 3001;

// The embedded LAN server always binds 3001 in production. ONLY the e2e build honours an override, so an
// isolated end-to-end test can run its own server on a spare port while a real production instance keeps
// 3001 (and the production DB) completely untouched. The production binary has no such env path at all.
#[cfg(feature = "e2e")]
fn resolve_sync_port() -> u16 {
    std::env::var("LATAIF_E2E_SYNC_PORT").ok().and_then(|s| s.parse::<u16>().ok()).unwrap_or(SYNC_PORT)
}
#[cfg(not(feature = "e2e"))]
fn resolve_sync_port() -> u16 {
    SYNC_PORT
}

#[tauri::command]
async fn sync_server_start(state: tauri::State<'_, AppHandleState>) -> Result<String, String> {
    state.server.start().await
}

/// M6-B2A2 — der manuelle Stop ist eine Owner-Aktion.
///
/// Vorher konnte jeder Renderer den Primary-Server der Filiale abschalten. Der INTERNE
/// Shutdown (M4-D `finalize_application_shutdown`) ruft `server.stop()` direkt in Rust und
/// ist davon nicht betroffen — er braucht keine Credentials und aendert keine Rolle.
///
/// Der Stop veraendert `primary_host_config` NICHT: das Geraet bleibt primary und startet
/// beim naechsten Mal wieder korrekt.
#[tauri::command]
async fn sync_server_stop(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<String, String> {
    let (conn, _id) = open_config_db(&state.server)?;
    sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    drop(conn);
    state.server.stop().await
}

#[tauri::command]
async fn sync_server_status(
    state: tauri::State<'_, AppHandleState>,
) -> Result<serde_json::Value, String> {
    let (running, port, self_token) = state.server.status().await;
    let ip = local_ip_address::local_ip()
        .map(|i| i.to_string())
        .unwrap_or_else(|_| "0.0.0.0".into());
    Ok(serde_json::json!({
        "running": running,
        "port": port,
        "ip": ip,
        "url": if running { format!("http://{}:{}", ip, port) } else { String::new() },
        // Self-Token wird nur returnt wenn Server gerade laeuft. JS in autoLanSetup
        // verwendet ihn als Sync-Auth-Token (kein expliziter Login noetig).
        "selfToken": self_token,
    }))
}

#[tauri::command]
async fn discover_lan_servers(timeout_secs: Option<u64>) -> Result<Vec<String>, String> {
    Ok(sync::discover_lan_servers(timeout_secs.unwrap_or(3)).await)
}

// ── M6-B2A — explicit static primary ────────────────────────────────────────
//
// The role now lives in the server DB, bound to this installation's id file — NOT in
// localStorage, which the client can rewrite and which cannot survive as an authority
// source. These commands are the only way the role ever changes; discovery cannot.

/// Open the server DB (creating/migrating it if needed) purely to read or write the role.
/// Kept separate from `SyncServer::start` so a client/unconfigured device can be asked
/// about its state without anything binding a port.
fn open_config_db(
    server: &sync::SyncServer,
) -> Result<(rusqlite::Connection, String), String> {
    let conn = sync::db::init_database(&server.db_path).map_err(|e| format!("DB init failed: {e}"))?;
    let id = sync::install_id::load_or_create(&server.db_path)
        .map_err(|e| format!("Install id unavailable: {e}"))?;
    Ok((conn, id))
}

#[tauri::command]
async fn primary_status(state: tauri::State<'_, AppHandleState>) -> Result<serde_json::Value, String> {
    let (conn, id) = open_config_db(&state.server)?;
    let cfg = sync::primary::load_config(&conn, "tenant-1", "branch-main")
        .map_err(|e| format!("Primary config unreadable: {e}"))?;
    let resolved = sync::primary::resolve_state(cfg.as_ref(), &id);
    Ok(serde_json::json!({
        "state": resolved.as_str(),
        "mode": cfg.as_ref().map(|c| c.mode.as_str()).unwrap_or("unconfigured"),
        "configured": cfg.is_some(),
        "mayWriteSync": resolved.may_write_sync(),
        "shouldServe": resolved.should_serve(),
        // Redacted on purpose: the full install id is a stable device identifier.
        "installIdShort": sync::install_id::redact(&id),
        "instanceMatches": cfg
            .as_ref()
            .and_then(|c| c.server_instance_id.as_deref())
            .map(|b| b == id),
    }))
}

/// Explicit, OWNER-AUTHORIZED action: set this installation's role. The only path that
/// ever writes `mode='primary'`, and it always binds to this install's id.
///
/// M6-B2A1 — why credentials: a Tauri command arrives from the renderer, and there is no
/// Rust-side session. A role or a `configured_by` passed in would be the caller vouching
/// for itself; a JWT would not help either, since the self-token carries `role="owner"`
/// and is handed to that same renderer. Only knowledge of the owner password — checked
/// against the bcrypt hash in the SERVER DB — is a boundary the renderer cannot cross by
/// itself. `configured_by` then comes from the verified lookup, never from the call.
#[tauri::command]
async fn primary_configure(
    state: tauri::State<'_, AppHandleState>,
    mode: String,
    email: String,
    password: String,
) -> Result<serde_json::Value, String> {
    let m = sync::primary::Mode::parse(&mode).ok_or_else(|| format!("unknown mode '{mode}'"))?;
    let (conn, id) = open_config_db(&state.server)?;

    let owner = sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;

    let applied = sync::primary::configure_as_owner(&conn, "tenant-1", "branch-main", m, &id, &owner)
        .map_err(|code| code.to_string())?;

    Ok(serde_json::json!({ "mode": applied.as_str(), "configuredBy": owner.user_id() }))
}

/// M6-B2A2 — der einzige Weg von einem Legacy-Hinweis zu `primary`.
///
/// Verlangt verifizierte Owner-Credentials UND die woertliche Bestaetigung. Der Grund:
/// `lataif_lan_mode='server'` und die Changelog-Historie sind beide **kopierbar** — eine
/// Vor-v0002-Server-DB traegt echte Historie und keine Bindung, also wuerde jede Kopie
/// sich sonst an ihre neue Installation binden. Erst diese Erklaerung des Owners macht
/// aus einer Spur eine Rolle.
#[tauri::command]
async fn primary_adopt_legacy(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    confirmation: String,
) -> Result<serde_json::Value, String> {
    let (conn, id) = open_config_db(&state.server)?;
    let owner = sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let m = sync::primary::adopt_legacy_as_owner(
        &conn,
        "tenant-1",
        "branch-main",
        &id,
        &owner,
        &confirmation,
    )
    .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "mode": m.as_str(), "adoptedBy": owner.user_id() }))
}

/// One-time adoption of the legacy `lataif_lan_mode` / `lataif_lan_setup_done` values.
/// Idempotent: once a row exists the legacy values are ignored forever, so a stale or
/// cleared localStorage can never re-decide the role.
#[tauri::command]
async fn primary_migrate_legacy(
    state: tauri::State<'_, AppHandleState>,
    legacy_mode: Option<String>,
    setup_done: bool,
) -> Result<serde_json::Value, String> {
    let (conn, id) = open_config_db(&state.server)?;
    let legacy = sync::primary::LegacyLanConfig { mode: legacy_mode, setup_done };
    let m = sync::primary::migrate_once(&conn, "tenant-1", "branch-main", &legacy, &id)
        .map_err(|e| format!("Legacy migration failed: {e}"))?;
    Ok(serde_json::json!({ "mode": m.as_str() }))
}

// ── M6-B2A4 — server owner provisioning ─────────────────────────────────────
//
// Local Tauri commands only. There is deliberately NO HTTP route: before the first
// provisioning this machine has no way to tell its owner from anyone else, so the only
// boundary available is local control of the OS and the running app. That is a real
// boundary — it is not a remotely authenticated one, and nothing here pretends it is.
//
// What this replaces: `init_database` used to seed `admin@lataif.com` / `admin` as owner
// of tenant-1/branch-main into every empty server DB, and nothing could change it. That
// constant satisfied `authorize_owner` (so B2A1/B2A2's owner gate was decoration) and
// `/auth/login`, which returns an OWNER JWT and thereby unlocked `/sync/push` to anyone
// on the same Wi-Fi.

/// Read-only. Needs no credentials: whether this server still needs setup is not a secret,
/// and the UI must be able to ask before it can sensibly prompt for anything.
#[tauri::command]
async fn server_owner_status(
    state: tauri::State<'_, AppHandleState>,
) -> Result<serde_json::Value, String> {
    let (conn, _id) = open_config_db(&state.server)?;
    let ready = sync::credentials::owner_credentials_ready(&conn);
    Ok(serde_json::json!({
        "provisioned": ready,
        "provisioningRequired": !ready,
        "minPasswordLength": sync::credentials::MIN_PASSWORD_LEN,
        // The UI must send this verbatim; it is not free text.
        "confirmationPhrase": sync::credentials::PROVISION_CONFIRMATION,
    }))
}

/// §6 — first provisioning of the embedded server's owner password.
///
/// Takes no current password: there is none, by construction. `provisioned_by` is the
/// fixed constant `local-bootstrap` and is never taken from the caller — at this moment no
/// verified identity exists to name, and recording a renderer-supplied one would be
/// writing a claim down as a fact.
#[tauri::command]
async fn server_owner_provision(
    state: tauri::State<'_, AppHandleState>,
    password: String,
    password_confirmation: String,
    confirmation: String,
) -> Result<serde_json::Value, String> {
    let (conn, _id) = open_config_db(&state.server)?;
    let user_id =
        sync::credentials::provision_owner(&conn, &password, &password_confirmation, &confirmation)
            .map_err(|code| code.to_string())?;
    // Deliberately no automatic primary claim and no automatic root-key import: setting a
    // password says who the owner is, not what this machine's role should be.
    Ok(serde_json::json!({ "provisioned": true, "userId": user_id }))
}

/// §8 — change the password of an already-provisioned owner. Requires the current one.
#[tauri::command]
async fn server_owner_change_password(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    current_password: String,
    new_password: String,
    new_password_confirmation: String,
) -> Result<serde_json::Value, String> {
    let (conn, _id) = open_config_db(&state.server)?;
    let user_id = sync::credentials::change_owner_password(
        &conn,
        &email,
        &current_password,
        &new_password,
        &new_password_confirmation,
    )
    .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "changed": true, "userId": user_id }))
}

// ── M6-B2B/B2C — tenant trust root, recovery bundle, authority certificates ──
//
// INACTIVE. These commands create and verify trust material; nothing consults it yet.
// `/sync/push` is still gated solely by the B2A role (`may_write_sync()`), and it stays
// that way until an explicit later slice activates the new contract. See
// `authority::tests::a20_no_sync_write_gate_was_activated`.
//
// Why every mutating command re-checks the owner: a Tauri command arrives from the
// renderer and there is no Rust-side session. The same reasoning as M6-B2A1 — only
// knowledge of the owner password, verified against the bcrypt hash in the server DB, is
// a boundary the renderer cannot cross by itself. `configured_by` / `issued_by` therefore
// always come from `OwnerAuth`, never from the call.

/// Everything a trust/authority command needs, resolved once, in Rust.
struct TrustCtx {
    conn: rusqlite::Connection,
    install_id: String,
    app_data_dir: std::path::PathBuf,
    primary_state: sync::primary::State,
}

/// Resolve the context. The `primary_state` is re-derived here from
/// `primary_host_config` + the install-id file — never taken from the caller.
fn trust_ctx(server: &sync::SyncServer) -> Result<TrustCtx, String> {
    let (conn, install_id) = open_config_db(server)?;
    // DATA-ROOT-I1 — the resolved root, not `db_path.parent()`.
    let app_data_dir = server.data_root.path().to_path_buf();
    let cfg = sync::primary::load_config(&conn, "tenant-1", "branch-main")
        .map_err(|e| format!("Primary config unreadable: {e}"))?;
    let primary_state = sync::primary::resolve_state(cfg.as_ref(), &install_id);
    Ok(TrustCtx { conn, install_id, app_data_dir, primary_state })
}

/// Read-only. Deliberately needs no credentials: knowing *whether* a root exists is not
/// a secret, and the owner must be able to see the state before being asked for a password.
#[tauri::command]
async fn trust_root_status(
    state: tauri::State<'_, AppHandleState>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let trust = sync::trust_root::resolve_trust_state(&c.conn, &c.app_data_dir, "tenant-1");
    let rec = sync::trust_root::load_active_root(&c.conn, "tenant-1")
        .map_err(|e| format!("Trust root unreadable: {e}"))?;
    // M6-B2C4 §9 — custody is the other half of "may this machine sign?", and it is the
    // half that is invisible from the filesystem. After a transfer commit the key file and
    // the root record both still look perfectly healthy on the source; only this says it
    // has stopped. Reporting it here is what makes "why can't I sign?" answerable without
    // reading the DB by hand.
    let custody = sync::transfer::custody_state(&c.conn, "tenant-1", &c.install_id)
        .map_err(|e| format!("Custody unreadable: {e}"))?;
    Ok(serde_json::json!({
        "state": trust.as_str(),
        // Both must hold. `trust.may_sign()` alone was the whole answer before B2C4 and is
        // now only the local-key half of it.
        "maySign": trust.may_sign() && custody.is_some_and(|s| s.may_sign()),
        "trustMaySign": trust.may_sign(),
        "custodyState": custody.map(|s| s.as_str()),
        "custodyMaySign": custody.map(|s| s.may_sign()),
        "configured": rec.is_some(),
        "rootKeyIdShort": rec.as_ref().map(|r| sync::trust_root::redact(&r.root_key_id)),
        // The fingerprint is public by design — it is what an owner compares by phone.
        "fingerprint": rec.as_ref().map(|r| r.fingerprint.clone()),
        "generation": rec.as_ref().map(|r| r.generation),
        "primaryState": c.primary_state.as_str(),
    }))
}

#[tauri::command]
async fn trust_root_initialize(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let rec = sync::trust_root::initialize_root(
        &c.conn,
        &c.app_data_dir,
        "tenant-1",
        &c.install_id,
        c.primary_state,
        &owner,
    )
    .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "rootKeyIdShort": sync::trust_root::redact(&rec.root_key_id),
        "fingerprint": rec.fingerprint,
        "generation": rec.generation,
        "createdBy": owner.user_id(),
    }))
}

/// Export the encrypted recovery bundle.
///
/// Two passwords, on purpose: the owner's login password authorizes the *server* action,
/// and a separate recovery passphrase encrypts the *file*. The bundle leaves the building,
/// so it must not be unlockable by the same secret that unlocks the shop.
///
/// Returns the bundle as a string; writing it somewhere is the caller's decision, so this
/// command never picks a path — least of all inside the app data dir, where it would sit
/// next to the key it is supposed to be a backup of.
#[tauri::command]
async fn trust_root_export_recovery(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    recovery_password: String,
    recovery_password_confirmation: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let _owner =
        sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    sync::recovery::validate_recovery_password(&recovery_password, &recovery_password_confirmation)
        .map_err(|code| code.to_string())?;

    let rec = sync::trust_root::load_active_root(&c.conn, "tenant-1")
        .map_err(|e| format!("Trust root unreadable: {e}"))?
        .ok_or_else(|| sync::trust_root::ERR_ROOT_KEY_MISSING.to_string())?;
    let key = sync::trust_root::load_key(&c.app_data_dir, &rec).map_err(|code| code.to_string())?;

    // Carry the last authority we know as a HINT. Recovery must not read it as a promise —
    // the lost primary may well have issued a higher epoch before it died (§14).
    let last = sync::authority::load_active(&c.conn, "tenant-1", "branch-main")
        .map_err(|e| format!("Authority unreadable: {e}"))?;
    let hints = sync::recovery::AuthorityHints {
        authority_id: last.as_ref().map(|a| a.authority_id.clone()),
        authority_epoch: last.as_ref().map(|a| a.authority_epoch),
        certificate_serial: last.as_ref().map(|a| a.certificate_serial.clone()),
    };

    let created_at: String = c
        .conn
        .query_row(
            "SELECT created_at FROM tenant_trust_roots WHERE root_key_id = ?1",
            rusqlite::params![rec.root_key_id],
            |r| r.get(0),
        )
        .unwrap_or_default();

    let bundle =
        sync::recovery::export_bundle(&key, &rec, &created_at, &recovery_password, &hints)
            .map_err(|code| code.to_string())?;
    let text = sync::recovery::serialize_bundle(&bundle).map_err(|code| code.to_string())?;

    Ok(serde_json::json!({
        "filename": sync::recovery::BUNDLE_FILENAME,
        "bundle": text,
        "fingerprint": rec.fingerprint,
    }))
}

#[tauri::command]
async fn trust_root_import_recovery(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    recovery_password: String,
    bundle: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    if !c.primary_state.may_write_sync() {
        return Err(sync::trust_root::ERR_ROOT_NOT_PRIMARY.to_string());
    }
    let imported = sync::recovery::import_bundle(&bundle, "tenant-1", &recovery_password)
        .map_err(|code| code.to_string())?;
    sync::trust_root::restore_root(
        &c.conn,
        &c.app_data_dir,
        &imported.record,
        imported.seed,
        &c.install_id,
        &owner,
    )
    .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "fingerprint": imported.record.fingerprint,
        "generation": imported.record.generation,
        // Hints only — the caller must treat these as "possibly stale" (§14).
        "lastKnownAuthorityEpoch": imported.hints.authority_epoch,
    }))
}

// ── M6-B2C commands ─────────────────────────────────────────────────────────

/// Build an issuing context. Fails closed if the root cannot sign.
fn issue_ready<'a>(
    c: &'a TrustCtx,
    rec: &'a sync::trust_root::TrustRootRecord,
    key: &'a sync::trust_root::RootKey,
    owner: &'a sync::primary::OwnerAuth,
) -> sync::authority::IssueContext<'a> {
    sync::authority::IssueContext {
        conn: &c.conn,
        tenant_id: "tenant-1",
        branch_id: "branch-main",
        install_id: &c.install_id,
        primary_state: c.primary_state,
        root: rec,
        key,
        owner,
    }
}

/// One door to a signing root, so every command reports the same precise reason when
/// there isn't one (missing → restore a bundle; lost → re-enrol; damaged → fix the file).
fn load_signing_root(
    c: &TrustCtx,
) -> Result<(sync::trust_root::TrustRootRecord, sync::trust_root::RootKey), String> {
    sync::trust_root::require_signing_root(&c.conn, &c.app_data_dir, "tenant-1")
        .map_err(|code| code.to_string())
}

#[tauri::command]
async fn authority_status(
    state: tauri::State<'_, AppHandleState>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let active = sync::authority::load_active(&c.conn, "tenant-1", "branch-main")
        .map_err(|e| format!("Authority unreadable: {e}"))?;
    let known = sync::authority::highest_known_epoch(&c.conn, "tenant-1", "branch-main")
        .map_err(|e| format!("Authority unreadable: {e}"))?;
    Ok(serde_json::json!({
        "configured": active.is_some(),
        "authorityEpoch": active.as_ref().map(|a| a.authority_epoch),
        "status": active.as_ref().map(|a| a.status.as_str()),
        "isThisInstallation": active
            .as_ref()
            .map(|a| a.server_instance_id == c.install_id),
        // "highest epoch THIS database knows" — deliberately not called "the" highest.
        "locallyKnownHighestEpoch": known,
        // The flag that keeps everyone honest about what this slice does.
        "enforcedForSyncWrites": false,
    }))
}

#[tauri::command]
async fn authority_initialize(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let (rec, key) = load_signing_root(&c)?;
    let cert = sync::authority::initialize_authority(&issue_ready(&c, &rec, &key, &owner))
        .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "authorityEpoch": cert.payload.authority_epoch,
        "certificateSerial": cert.payload.certificate_serial,
        "issuedBy": owner.user_id(),
    }))
}

// ── M6-B2C4 §8 — the two-phase transfer, T1 … T7 ────────────────────────────
//
// The old `authority_issue_transfer` / `authority_import_transfer` pair is gone. It moved a
// certificate and called that a transfer, while the private root key — the only thing that
// can sign — stayed on the source. These seven commands move the key, under the owner's
// passphrase, with one irreversible step in the middle.
//
// OWNER BOUNDARY, stated plainly: T1 (`issue`), T4 (`confirm`), T5 (`commit`) and the abort
// run on the SOURCE and go through the hardened `authorize_owner`. T2 (`import`), T3
// (`receipt`) and T7 (`activate`) run on the TARGET, which by definition may not have this
// tenant's user table yet — a fresh machine has no owner to authenticate against. Their gate
// is therefore local and different in kind: possession of the package plus its passphrase,
// and the install-id binding in the AAD. Claiming they were owner-authenticated would be a
// lie; this comment is where that is said out loud instead.

/// T1 — the source issues the transfer package. Nothing changes hands yet.
#[tauri::command]
async fn authority_transfer_issue(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    target_install_id: String,
    passphrase: String,
    passphrase_confirmation: String,
    confirmation: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let (rec, key) = load_signing_root(&c)?;
    let req = sync::transfer::IssueRequest {
        conn: &c.conn,
        tenant_id: "tenant-1",
        branch_id: "branch-main",
        install_id: &c.install_id,
        primary_state: c.primary_state,
        root: &rec,
        key: &key,
        owner: &owner,
    };
    let (bundle, record) = sync::transfer::issue(
        &req,
        target_install_id.trim(),
        &passphrase,
        &passphrase_confirmation,
        &confirmation,
    )
    .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "transferId": record.transfer_id,
        "bundle": bundle.to_json().map_err(|c| c.to_string())?,
        "filename": sync::transfer::TRANSFER_FILENAME,
        "state": record.state.as_str(),
    }))
}

/// T2 — the target imports the package. Local gate; see the boundary note above.
#[tauri::command]
async fn authority_transfer_import(
    state: tauri::State<'_, AppHandleState>,
    bundle: String,
    passphrase: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let outcome =
        sync::transfer::import(&c.conn, &c.app_data_dir, &bundle, &c.install_id, &passphrase)
            .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "outcome": format!("{outcome:?}") }))
}

/// T3 — the target proves the import. Re-runnable after a crash.
#[tauri::command]
async fn authority_transfer_receipt(
    state: tauri::State<'_, AppHandleState>,
    transfer_id: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let receipt =
        sync::transfer::create_receipt(&c.conn, &c.app_data_dir, transfer_id.trim(), &c.install_id)
            .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "receipt": receipt.to_json().map_err(|c| c.to_string())?,
        "confirmationLevel": receipt.confirmation_level,
    }))
}

/// T4 — the source verifies the receipt.
#[tauri::command]
async fn authority_transfer_confirm(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    receipt: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let (rec, _key) = load_signing_root(&c)?;
    sync::transfer::confirm_receipt(&c.conn, &c.app_data_dir, &receipt, &c.install_id, &rec)
        .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "state": "target_confirmed",
        "confirmationLevel": sync::transfer::CONFIRMATION_LEVEL,
    }))
}

/// T5 — the source stops being the authority. Irreversible.
#[tauri::command]
async fn authority_transfer_commit(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    transfer_id: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    sync::transfer::commit(&c.conn, transfer_id.trim(), &c.install_id, &owner)
        .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "state": "committed" }))
}

/// T6 — the source hands out the commit secret. Re-exportable after a crash.
#[tauri::command]
async fn authority_transfer_commit_token(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    transfer_id: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let token =
        sync::transfer::export_commit_token(&c.conn, &c.app_data_dir, transfer_id.trim(), &c.install_id)
            .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "token": token.to_json().map_err(|c| c.to_string())? }))
}

/// T7 — the target becomes the authority. Local gate; see the boundary note above.
#[tauri::command]
async fn authority_transfer_activate(
    state: tauri::State<'_, AppHandleState>,
    token: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let outcome = sync::transfer::activate(&c.conn, &c.app_data_dir, &token, &c.install_id)
        .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "outcome": format!("{outcome:?}"),
        // The transfer moves custody, never the B2A role. Saying so in the response keeps
        // the caller from assuming the machine is now a primary.
        "primaryRoleUnchanged": true,
    }))
}

/// §10 — the source aborts. Only before the commit.
#[tauri::command]
async fn authority_transfer_abort(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    transfer_id: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let (rec, _key) = load_signing_root(&c)?;
    let token = sync::transfer::abort(&c.conn, &c.app_data_dir, transfer_id.trim(), &c.install_id, &rec)
        .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "token": token.to_json().map_err(|c| c.to_string())? }))
}

/// §10 — the target stands down.
#[tauri::command]
async fn authority_transfer_abort_import(
    state: tauri::State<'_, AppHandleState>,
    token: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    sync::transfer::import_abort(&c.conn, &c.app_data_dir, &token, &c.install_id)
        .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "state": "aborted" }))
}

// ── M6-B2DE — device identity, enrollment and cutover readiness ──────────────
//
// OWNER BOUNDARY, restated for this slice because it is not the same on both sides:
//
//   * The DEVICE side (`device_status`, `device_create_enrollment_request`,
//     `device_import_enrollment_response`) runs on a machine that may have no owner at all —
//     `users` is not a synced table, so a fresh client has no owner row for this tenant.
//     Their gate is local: possession of the device key, and the install-id + public-key
//     binding the certificate carries. Calling `authorize_owner` there would be theatre.
//
//   * The SERVER side (`device_approve_enrollment`, `device_revoke`, `device_retire`,
//     `device_mark_compromised`, `device_begin_reenrollment`, and every inventory/cutover
//     command) runs on the primary and goes through the hardened `authorize_owner`.
//
// No HTTP route is added by any of this. /sync/push and /sync/pull are untouched (§14).

/// The device's own view of itself. Read-only; creates nothing.
#[tauri::command]
async fn device_status(state: tauri::State<'_, AppHandleState>) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    // The registry wins over the local files. A device whose owner revoked it an hour ago
    // still has a perfectly healthy key and certificate on disk — asking only the disk would
    // answer "Enrolled" forever, which is the one answer that must not be possible here.
    let st = sync::device::resolve_state_with_registry(&c.conn, &c.app_data_dir);
    let local_only = sync::device::resolve_state(&c.app_data_dir);
    let cert = sync::device::load_certificate(&c.app_data_dir).ok();
    Ok(serde_json::json!({
        "state": st.as_str(),
        "canProvePossession": st.can_prove_possession(),
        // Surfaced separately so the difference is visible rather than resolved silently:
        // when these disagree, the registry revoked a device that does not know it yet.
        "localFileState": local_only.as_str(),
        "deviceIdShort": sync::device::load_identity(&c.app_data_dir)
            .ok()
            .map(|k| sync::trust_root::redact(k.device_id())),
        "certificateSerial": cert.as_ref().map(|x| x.payload.certificate_serial.clone()),
        "deviceRole": cert.as_ref().map(|x| x.payload.device_role.clone()),
        "capabilities": cert.as_ref().map(|x| x.payload.capabilities.clone()),
        // §8 — whether a tenant root has been pinned out-of-band on this machine. Once true,
        // a re-import that names a different root is refused; the UI can show the pin status
        // so an owner knows the device is anchored, not merely holding a certificate.
        "trustAnchorPinned": sync::device::trust_anchor_exists(&c.app_data_dir),
        // §5 — whether the stored certificate still verifies against the PINNED anchor (same
        // tenant/branch/root/generation, signature by the pinned root). False when unenrolled,
        // or if a certificate and anchor ever disagreed — the honest signal the UI can show.
        "certificateMatchesAnchor":
            sync::device::verify_certificate_against_anchor(&c.app_data_dir).is_ok(),
        // The transfer of a certificate never grants a role on the LAN. Saying so in the
        // response keeps a caller from assuming enrollment changed anything about the host.
        "primaryRoleUnchanged": true,
    }))
}

/// §6 — the device creates its key (once) and a signed enrollment request.
#[tauri::command]
async fn device_create_enrollment_request(
    state: tauri::State<'_, AppHandleState>,
    requested_role: String,
    requested_capabilities: Vec<String>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    // `load_or_create` never re-keys a damaged or certificate-bearing install: it fails.
    let key = sync::device::load_or_create_identity(&c.app_data_dir).map_err(|e| e.to_string())?;
    let req = sync::device::create_enrollment_request(
        &key,
        &c.install_id,
        "tenant-1",
        "branch-main",
        requested_role.trim(),
        &requested_capabilities,
        1,
        3,
    )
    .map_err(|e| e.to_string())?;
    // §7 — persist the request locally the moment it is created. The import path checks the
    // signed approval's request id + nonce against THIS stored request, so it must be on disk
    // before the response ever comes back.
    sync::device::store_enrollment_request(&c.app_data_dir, &req).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "request": req.to_json().map_err(|e| e.to_string())?,
        "filename": "device-enrollment-request.lataif",
        "requestId": req.request_id,
        // What the file proves, spelled out where the caller sees it.
        "proves": "possession of this device's private key",
        "doesNotProve": "owner consent, tenant membership, or any capability",
    }))
}

/// §7 — the owner approves a request and the authority signs a device certificate.
#[tauri::command]
async fn device_approve_enrollment(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    request: String,
    granted_role: String,
    granted_capabilities: Vec<String>,
    device_label: Option<String>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let req = sync::device::EnrollmentRequest::from_json(&request).map_err(|e| e.to_string())?;
    let (rec, key) = load_signing_root(&c)?;
    // §7 — an active authority AND an active custody are required. `require_signing_authority`
    // is the M6-B2C4 gate; going around it would let a retired host mint device identities.
    let current = sync::authority::require_signing_authority(
        &c.conn, "tenant-1", "branch-main", &c.install_id, c.primary_state, &rec,
    )
    .map_err(|e| e.to_string())?;

    let grant = sync::device::EnrollmentGrant {
        tenant_id: "tenant-1",
        branch_id: "branch-main",
        device_role: granted_role.trim(),
        capabilities: &granted_capabilities,
        protocol_min: 1,
        protocol_max: 3,
        device_label: device_label.as_deref(),
    };
    let (cert, resp) = sync::device::approve_enrollment(
        &c.conn,
        &req,
        &grant,
        &rec,
        &key,
        &current.authority_id,
        current.authority_epoch,
        // §7 — the root-signed authority certificate, verbatim, so the target can verify the
        // whole chain from a root it does not yet trust.
        &current.certificate,
        &owner,
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "response": resp.to_json().map_err(|e| e.to_string())?,
        "filename": "device-enrollment-response.lataif",
        "certificateSerial": cert.payload.certificate_serial,
        "deviceId": cert.payload.device_id,
        // §8 — the fingerprint the TARGET owner must confirm out-of-band before importing.
        // Surfaced here so the primary's UI can show it (as text and a QR code) for a
        // side-by-side check. It is NOT a secret — it is a value that must be compared, and
        // comparing it is what anchors trust.
        "tenantRootFingerprint": resp.tenant_root_fingerprint,
        // The grant decides these, never the request.
        "grantedRole": cert.payload.device_role,
        "grantedCapabilities": cert.payload.capabilities,
    }))
}

/// §8 — the device adopts its certificate, pinning the tenant root out-of-band.
///
/// `expected_root_fingerprint` is the 64 hex characters the owner confirmed through a separate
/// channel (a QR code from the primary, a phone call). On a first import it is mandatory — the
/// target has no prior knowledge of the root, so this human-confirmed value is the anchor. It
/// is deliberately NOT read from the response file: a fingerprint taken from the same file that
/// carries the chain would let the file vouch for itself, which is exactly what §8 forbids.
///
/// Local gate; the target may have no owner (see the boundary note above), so there is no
/// `authorize_owner` here — possession of the device key, the install-id binding, and the
/// out-of-band fingerprint are the trust.
#[tauri::command]
async fn device_import_enrollment_response(
    state: tauri::State<'_, AppHandleState>,
    response: String,
    expected_root_fingerprint: Option<String>,
    expected_request_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let outcome = sync::device::import_enrollment_response(
        &c.app_data_dir,
        &response,
        &c.install_id,
        expected_root_fingerprint.as_deref(),
        expected_request_id.as_deref(),
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "outcome": format!("{outcome:?}"),
        "state": sync::device::resolve_state(&c.app_data_dir).as_str(),
        // §8 — none of these happen here.
        "primaryClaimed": false,
        "serverStarted": false,
        "lanModeChanged": false,
    }))
}

/// §9 — the owner ends a device's life. One command, an explicit reason code.
#[tauri::command]
async fn device_revoke(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    device_id: String,
    reason_code: String,
    note: Option<String>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    // The three flavours are separate values, not a boolean: "revoked" and "compromised"
    // call for different responses from a human reading the log later.
    let reason = match reason_code.as_str() {
        "revoked" => sync::device::RevokeReason::Revoked,
        "retired" => sync::device::RevokeReason::Retired,
        "compromised" => sync::device::RevokeReason::Compromised,
        _ => return Err("DEVICE_REVOKE_REASON_INVALID".to_string()),
    };
    sync::device::revoke_device(&c.conn, device_id.trim(), reason, note.as_deref(), &owner)
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "deviceId": device_id, "reasonCode": reason_code, "irreversible": true }))
}

/// §9 — the owner asks a device to come back with a new keypair.
#[tauri::command]
async fn device_begin_reenrollment(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    device_id: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    sync::device::begin_reenrollment(&c.conn, device_id.trim(), &owner).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "deviceId": device_id,
        "state": "reenrollment_required",
        // There is no silent key rotation: the old certificate names a key nobody holds.
        "oldCertificate": "superseded",
    }))
}

// ── §10/§11 — the legacy inventory ──────────────────────────────────────────

#[tauri::command]
async fn inventory_add_item(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    owner_label: String,
    device_description: Option<String>,
    expected_user_or_location: Option<String>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let id = sync::cutover::add_item(
        &c.conn,
        "tenant-1",
        "branch-main",
        &owner_label,
        device_description.as_deref(),
        expected_user_or_location.as_deref(),
        &owner,
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "inventoryItemId": id, "status": "expected" }))
}

/// §10 — link an item to a device. Explicit, by a human, always.
#[tauri::command]
async fn inventory_link_device(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    inventory_item_id: String,
    device_id: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    sync::cutover::link_to_device(&c.conn, inventory_item_id.trim(), device_id.trim(), &owner)
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "status": "enrolled", "linkedBy": "owner" }))
}

#[tauri::command]
async fn inventory_resolve_item(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    inventory_item_id: String,
    status: String,
    reason: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let st = sync::cutover::ItemStatus::parse(&status).ok_or("INVENTORY_INVALID")?;
    sync::cutover::resolve_item(&c.conn, inventory_item_id.trim(), st, &reason, &owner)
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "status": st.as_str(), "resolved": st.is_resolved() }))
}

#[tauri::command]
async fn inventory_list(state: tauri::State<'_, AppHandleState>) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let items = sync::cutover::list_items(&c.conn, "tenant-1", "branch-main")
        .map_err(|e| e.to_string())?;
    let rows: Vec<serde_json::Value> = items
        .iter()
        .map(|i| {
            serde_json::json!({
                "inventoryItemId": i.inventory_item_id,
                "ownerLabel": i.owner_label,
                "status": i.status.as_str(),
                "resolved": i.status.is_resolved(),
                "linkedDeviceId": i.linked_device_id,
                "resolutionReason": i.resolution_reason,
            })
        })
        .collect();
    Ok(serde_json::json!({
        "items": rows,
        "unresolvedCount": items.iter().filter(|i| !i.status.is_resolved()).count(),
    }))
}

/// §11 — the owner attests the inventory is complete.
#[tauri::command]
async fn inventory_attest(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    confirmation: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let att =
        sync::cutover::attest_inventory(&c.conn, "tenant-1", "branch-main", &confirmation, &owner)
            .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "attestationId": att.attestation_id,
        "itemCount": att.item_count,
        "resolvedCount": att.resolved_count,
        "statementVersion": att.statement_version,
        // §11 — the app MUST show this. It is returned with the result so a UI cannot render
        // a success without the sentence that says what was actually claimed.
        "statement": sync::cutover::STATEMENT_TEXT,
        "isTechnicalProof": false,
    }))
}

/// §12 — readiness. Read-only, and it never activates anything.
#[tauri::command]
async fn cutover_readiness(state: tauri::State<'_, AppHandleState>) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let r = sync::cutover::evaluate_readiness(
        &c.conn, "tenant-1", "branch-main", &c.install_id, c.primary_state,
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "state": r.state.as_str(),
        "isReady": r.is_ready(),
        "blockingReasons": r.blocking_reasons,
        "hasAttestation": r.has_attestation,
        "allItemsResolved": r.all_items_resolved,
        "allEnrolledItemsHaveActiveCertificates": r.all_enrolled_items_have_active_certificates,
        "hasActiveAuthority": r.has_active_authority,
        "hasActiveRootCustody": r.has_active_root_custody,
        "ownerProvisioned": r.owner_provisioned,
        "staticPrimaryBindingValid": r.static_primary_binding_valid,
        "legacyActivityAfterAttestation": r.legacy_activity_after_attestation,
        // §12 — always false here. B3/B4 owns the v4 write path.
        "protocolV4WritePathReady": r.protocol_v4_write_path_ready,
        "readyMeansPreparedNotActivated": true,
    }))
}

#[tauri::command]
async fn cutover_mark_ready(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let r = sync::cutover::mark_ready(
        &c.conn, "tenant-1", "branch-main", &c.install_id, c.primary_state, &owner,
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "state": r.state.as_str(), "isReady": r.is_ready() }))
}

/// §12 — the activation attempt, which always refuses in this slice.
///
/// It exists so the refusal is a tested contract instead of an absence. Legacy clients keep
/// working; nothing here can stop them.
#[tauri::command]
async fn cutover_attempt_activation(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    sync::cutover::attempt_activation(
        &c.conn, "tenant-1", "branch-main", &c.install_id, c.primary_state,
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "activated": false }))
}

/// §14 — forced takeover when the old primary is gone for good.
///
/// The result is `recovery_pending` unless this database provably holds the full epoch
/// history. That is the honest answer: we cannot know what a machine we cannot reach
/// issued before it died, and inventing a safe-looking epoch jump would only hide it.
#[tauri::command]
async fn authority_prepare_recovery(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    confirmation: String,
    hint_epoch: Option<i64>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let (rec, key) = load_signing_root(&c)?;
    let (cert, status) = sync::authority::prepare_recovery(
        &issue_ready(&c, &rec, &key, &owner),
        hint_epoch,
        &confirmation,
    )
    .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({
        "authorityEpoch": cert.payload.authority_epoch,
        "status": status.as_str(),
        "isActive": status == sync::authority::CertStatus::Active,
        "certificateSerial": cert.payload.certificate_serial,
    }))
}

#[tauri::command]
async fn authority_revoke(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    authority_id: String,
    reason: Option<String>,
) -> Result<serde_json::Value, String> {
    let c = trust_ctx(&state.server)?;
    let owner = sync::primary::authorize_owner(&c.conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    sync::authority::revoke_authority(
        &c.conn,
        "tenant-1",
        "branch-main",
        &authority_id,
        reason.as_deref(),
        &owner,
    )
    .map_err(|code| code.to_string())?;
    Ok(serde_json::json!({ "revoked": true, "revokedBy": owner.user_id() }))
}

// Raw-Druck von ZPL an einen benannten Drucker (Zebra-Tags). Windows-only;
// auf anderen Plattformen ein sauberer Fehler statt Compile-Bruch.
#[tauri::command]
fn print_raw_zpl(printer: String, zpl: String) -> Result<u32, String> {
    #[cfg(windows)]
    {
        printing::print_raw(&printer, zpl.as_bytes())
    }
    #[cfg(not(windows))]
    {
        let _ = (printer, zpl);
        Err("Raw-Druck wird nur unter Windows unterstützt.".to_string())
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// M4-D — Native Close Finalization (nach durablem Frontend-Flush)
// ═══════════════════════════════════════════════════════════════════════════
//
// Ausgangslage (M4-C, empirisch belegt): der alte Close-Pfad rief im Webview `win.destroy()`
// (in Tauri v2 mangels `core:window:allow-destroy` still abgelehnt) und beendete den Prozess
// dann NUR ueber einen Webview-`setTimeout(2000) → proc.exit(0)`-Fallback. Wird der Webview
// suspendiert/okkludiert (minimiert), laeuft dieser JS-Timer nicht mehr → der Prozess terminiert
// nicht, Port 3001 bleibt belegt.
//
// Loesung: den finalen Prozess-Exit NICHT an einen Webview-Timer koppeln. Das Frontend ruft NACH
// bestaetigter durabler Persistenz genau diesen Command; ab hier uebernimmt Rust nativ: den
// eingebetteten Sync-Server idempotent stoppen (Port 3001 freigeben) und `AppHandle::exit(0)`.
// Der Finalizer fuehrt bewusst KEINE DB-/Persistenzoperation aus (die liegt vollstaendig im
// Frontend/M2/M4) und loggt keine Geschaeftsdaten.

// Idempotenz-Guard: der Shutdown-Finalizer darf pro Prozess nur EINMAL wirken (schneller Doppel-X
// bzw. doppelter invoke → kein zweiter Server-Stop, kein zweiter Exit).
static SHUTDOWN_STARTED: AtomicBool = AtomicBool::new(false);

mod shutdown {
    use std::time::Duration;

    /// Reiner, injizierbarer Finalisierungs-Ablauf — ohne Tauri und ohne echten Prozess-Exit,
    /// damit Reihenfolge (Server-Stop VOR Exit), Idempotenz und Timeout-Verhalten unit-testbar sind.
    ///
    ///   proceed == false → Doppelaufruf: NICHTS tun (kein zweiter Stop, kein zweiter Exit).
    ///   sonst            → Sync-Server stoppen (mit hartem Zeitdeckel) → danach exit_application() 1×.
    ///
    /// Der Zeitdeckel garantiert, dass ein haengender/fehlerhafter Server-Stop den nativen Exit
    /// NIEMALS blockiert: der Frontend-Flush ist zu diesem Zeitpunkt bereits durabel bestaetigt, es
    /// darf nichts mehr die Terminierung offenhalten. Ein Timeout ist KEIN Fehler.
    /// Es gibt bewusst keinen DB-/Persistenz-Parameter — der Ablauf kann gar nichts speichern.
    pub async fn finalize_shutdown_sequence<S, F>(
        proceed: bool,
        stop_timeout: Duration,
        stop_server: S,
        exit_application: F,
    ) -> bool
    where
        S: std::future::Future<Output = ()>,
        F: FnOnce(),
    {
        if !proceed {
            return false;
        }
        // Server-Stop mit Deckel — bei Timeout ODER Erfolg geht es zum Exit (Ergebnis egal).
        let _ = tokio::time::timeout(stop_timeout, stop_server).await;
        exit_application();
        true
    }
}

// M4-D — Nativer Close-Finalizer. Das Frontend ruft diesen Command AUSSCHLIESSLICH nach einem
// erfolgreich bestaetigten durablen DB-Flush (prepareAndCloseApplication). Terminierung liegt
// damit nativ bei Rust statt an einem fragilen Webview-Timer.
//
// POST-PARITY R7C N1 — der Abschluss verlangt KEINEN `AppHandleState` mehr. Den verwaltet nur ein
// Start mit Datenwurzel; ein Start ohne (PC2 im Client-Modus, die Erstlauf-Weiche) hat nie einen
// Server gebaut, eine Bruecke installiert oder eine Datenbank geoeffnet. Als Kommando-Parameter
// liess Tauri den Aufruf dort gar nicht erst zu („state not managed") → das Fenster blieb offen.
// Jetzt: gibt es den Zustand, wird sein Server gestoppt; gibt es ihn nicht, gibt es nichts zu
// stoppen — nur zu beenden. Kein Ersatzzustand, kein Server-Start, keine Datei.
#[tauri::command]
async fn finalize_application_shutdown(app: tauri::AppHandle) -> Result<(), String> {
    // Idempotenz gegen Doppel-X: nur der erste Aufruf wirkt (atomarer compare_exchange).
    let proceed = SHUTDOWN_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok();
    // CENTRAL-C1 — ab hier nimmt die Bruecke nichts mehr an, und wer noch wartet, bekommt eine
    // Begruendung statt einer Antwort, die niemand mehr geben kann. Vor dem Serverstop, damit
    // zwischen "Server laeuft noch" und "Renderer ist weg" kein Auftrag mehr eingeht.
    if let Some(b) = bridge::global() { b.stop_accepting(); }
    // MULTI-BRANCH Stufe 2 — ein vorgemerkter Filialabzug wird noch geschrieben (nach dem durablen Speichern
    // des Renderers; begrenzt auf 20 s; Fehler blockieren das Schließen nie).
    if proceed {
        let a = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || filialabzug_dienst::beim_schliessen(&a)).await;
    }
    // Arc/Handle vor dem await klonen — kein State-Borrow ueber den await-Punkt.
    let server = app.try_state::<AppHandleState>().map(|s| s.server.clone());
    let app_handle = app.clone();
    shutdown::finalize_shutdown_sequence(
        proceed,
        std::time::Duration::from_secs(3),
        // Server-Stop ist idempotent (SyncServer::stop → Ok bei "nicht laufend"); Fehler/Timeout
        // duerfen den Exit nicht blockieren → Ergebnis bewusst verworfen.
        async move {
            if let Some(server) = server {
                let _ = server.stop().await;
            }
        },
        move || app_handle.exit(0),
    )
    .await;
    Ok(())
}

// ── CENTRAL-C1 — die Renderer-Seite der Kommandobrücke ────────────────────
//
// Zwei Kommandos, und beide sind bewusst schmal: der Renderer sagt „ich bin bereit" und bekommt
// dafür seine Generationsnummer, und er liefert Antworten unter der Kennung ab, die Rust vergeben
// hat. Er kann keine Kennung erfinden, die niemand angefordert hat — dann findet die Antwort
// keinen Wartenden und verfällt.

/// Wie ein Auftrag das Fenster erreicht. Der einzige Ort, an dem die Brücke Tauri kennt.
struct WindowSink {
    app: tauri::AppHandle,
}

impl bridge::CommandSink for WindowSink {
    fn deliver(&self, envelope: &bridge::Envelope) -> Result<(), String> {
        use tauri::Emitter;
        // camelCase nach draußen — der Renderer liest `opId`.
        //
        // CENTRAL-C3B: die Identitaet gehoert MIT. Sie wird hier von Hand zusammengesetzt wie der
        // Rest, und genau deshalb fiel sie beim ersten Versuch heraus: ein neues Feld am Umschlag
        // erreicht den Renderer nicht, solange es hier nicht steht. Ohne sie weist der Renderer
        // jede Buchung ab (`BRIDGE_IDENTITY_MISSING`) — fail-closed, aber eben auch: es geht nichts.
        let payload = serde_json::json!({
            "opId": envelope.op_id,
            "op": envelope.op,
            "generation": envelope.generation,
            "payload": envelope.payload,
            "identity": envelope.identity,
        });
        self.app
            .emit(bridge::EVENT_COMMAND, payload)
            .map_err(|e| e.to_string())
    }
}

/// Der Renderer meldet, dass seine Geschäftsmaschine läuft. Gibt die Nummer dieses
/// Renderer-Lebens zurück; alles, was für ein früheres Leben offen war, ist damit beendet.
#[tauri::command]
fn bridge_announce_ready() -> Result<u64, String> {
    match bridge::global() {
        Some(b) => Ok(b.announce_generation()),
        None => Err("BRIDGE_NOT_INSTALLED".to_string()),
    }
}

/// Die Antwort auf genau einen Auftrag.
#[tauri::command]
fn bridge_reply(op_id: String, generation: u64, reply: bridge::Reply) -> Result<(), String> {
    match bridge::global() {
        Some(b) => b.reply(&op_id, generation, reply).map_err(|e| e.code().to_string()),
        None => Err("BRIDGE_NOT_INSTALLED".to_string()),
    }
}

// POST-RELEASE-SHUTDOWN — stop the LAN server and CONFIRM the listener is actually released before a
// coordinated relaunch spawns the replacement. `SyncServer::stop` aborts the serve task, but the OS may
// hold the socket briefly; we prove the port is free by re-binding it (then dropping the probe). Without
// this, the replacement's auto-start could still hit AddrInUse. Bounded: returns an error on timeout so
// the coordinator ABORTS the relaunch (no replacement) rather than spawning into a still-bound port.
#[tauri::command]
async fn stop_server_and_confirm_free(
    state: tauri::State<'_, AppHandleState>,
) -> Result<(), String> {
    let server = state.server.clone();
    let port = server.port;
    server.stop().await?;
    // Poll a re-bind of 0.0.0.0:port until it succeeds (listener freed) or we time out.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
            Ok(l) => {
                drop(l); // immediately release the probe so the replacement can bind
                return Ok(());
            }
            Err(_) if std::time::Instant::now() < deadline => {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
            Err(e) => return Err(format!("listener still bound on port {port}: {e}")),
        }
    }
}

// POST-RELEASE-SHUTDOWN — rollback for an aborted coordinated relaunch: remove a just-written backup
// intent so an aborted relaunch never leaves a pending backup that a later boot would consume. Only
// deletes a not-yet-run pending intent (reversible/fail-safe: at worst the scheduled backup is
// cancelled). Called by the coordinator during abort; no DB/media mutation.
#[tauri::command]
fn clear_pending_backup_intent(app_handle: tauri::AppHandle) -> Result<(), String> {
    let app_dir = data_root_of(&app_handle)?;
    media::backup::clear_backup_intent(&app_dir).map_err(|code| code.code().to_string())
}

// SHUTDOWN-FINAL — rollback for an aborted coordinated RESTORE: remove a just-scheduled restore intent so a
// shutdown that could not complete the relaunch never leaves a pending restore that the next boot would
// silently apply. Only deletes the not-yet-applied pending intent (reversible: the restore is cancelled and
// the app reopens the CURRENT data). No DB/media mutation.
#[tauri::command]
fn clear_pending_restore_intent(app_handle: tauri::AppHandle) -> Result<(), String> {
    let app_dir = data_root_of(&app_handle)?;
    media::restore_recovery::clear_intent(&app_dir).map_err(|code| code.code().to_string())
}

// MOBILE-04B2A6-I1 — the runtime gate is now EVIDENCE-DRIVEN. It reads the fresh active binding for the
// install and opens ONLY on an exact (tenant, branch, binding_revision) match; missing / unconfigured /
// stale / mismatched all fail closed. `fence_runtime_scope` reads only `mobile_runtime_scope`, so a
// minimal table with directly-inserted rows is a faithful, migration-free harness for the gate.
#[cfg(test)]
mod mobile_runtime_gate_tests {
    use super::sync::mobile_runtime_scope::RuntimeScopeExpectation;
    use rusqlite::Connection;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE mobile_runtime_scope (
                server_instance_id TEXT NOT NULL, binding_revision INTEGER NOT NULL,
                tenant_id TEXT NOT NULL, branch_id TEXT NOT NULL, configured_by TEXT NOT NULL,
                configured_at TEXT NOT NULL, status TEXT NOT NULL);",
        )
        .unwrap();
        c
    }
    fn bind(c: &Connection, rev: i64, tenant: &str, branch: &str, status: &str) {
        c.execute(
            "INSERT INTO mobile_runtime_scope
               (server_instance_id, binding_revision, tenant_id, branch_id, configured_by, configured_at, status)
             VALUES ('inst', ?1, ?2, ?3, 'owner', 't', ?4)",
            rusqlite::params![rev, tenant, branch, status],
        )
        .unwrap();
    }
    fn exp(rev: i64, tenant: &str, branch: &str) -> RuntimeScopeExpectation {
        RuntimeScopeExpectation { server_instance_id: "inst".into(), binding_revision: rev, tenant_id: tenant.into(), branch_id: branch.into() }
    }

    // No binding at all → blocked (fail closed) with the conflict code, never a silent open.
    #[test]
    fn gate_blocks_without_binding() {
        let c = db();
        let e = super::mobile_runtime_gate(&c, &exp(1, "tenant-1", "branch-main")).unwrap_err();
        assert_eq!(e, super::sync::mobile_runtime_scope::ERR_RUNTIME_SCOPE_REVISION_CONFLICT);
    }

    // A valid active binding + the EXACT scope opens; any tenant/branch/revision drift blocks.
    #[test]
    fn gate_opens_on_exact_binding_blocks_mismatch_and_stale() {
        let c = db();
        bind(&c, 1, "tenant-1", "branch-main", "active");
        assert!(super::mobile_runtime_gate(&c, &exp(1, "tenant-1", "branch-main")).is_ok());
        assert!(super::mobile_runtime_gate(&c, &exp(2, "tenant-1", "branch-main")).is_err(), "stale revision blocked");
        assert!(super::mobile_runtime_gate(&c, &exp(1, "tenant-x", "branch-main")).is_err(), "wrong tenant blocked");
        assert!(super::mobile_runtime_gate(&c, &exp(1, "tenant-1", "branch-x")).is_err(), "wrong branch blocked");
    }

    // After a rebind (old row superseded, new active revision) the OLD revision no longer opens.
    #[test]
    fn gate_follows_rebind_and_blocks_the_superseded_revision() {
        let c = db();
        bind(&c, 1, "tenant-1", "branch-main", "superseded");
        bind(&c, 2, "tenant-acme", "branch-acme", "active");
        assert!(super::mobile_runtime_gate(&c, &exp(1, "tenant-1", "branch-main")).is_err(), "old revision blocked after rebind");
        assert!(super::mobile_runtime_gate(&c, &exp(2, "tenant-acme", "branch-acme")).is_ok(), "only the new binding opens");
    }
}

// CENTRAL-C1 — die Kommandobruecke an ihren vier Lebenszyklusfaellen.
#[cfg(test)]
#[path = "bridge_tests.rs"]
mod bridge_tests;

// DATA-ROOT-B1a — die vollstaendige Fernbedienungs-Oberflaeche eines Starts ohne Datenwurzel.
#[cfg(test)]
#[path = "first_run_ipc_tests.rs"]
mod first_run_ipc_tests;

#[cfg(test)]
mod shutdown_tests {
    use super::shutdown::finalize_shutdown_sequence;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    // Hinweis "keine DB-Operation": der Helper hat gar keinen DB-/Persistenz-Parameter — er KANN
    // strukturell nichts speichern. Diese Tests decken Reihenfolge, Idempotenz und Timeout ab.

    #[tokio::test]
    async fn stops_server_before_exit_when_running() {
        // Gemeinsames Reihenfolge-Log → "stop" muss vor "exit" stehen.
        let log = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let l1 = log.clone();
        let l2 = log.clone();
        let ran = finalize_shutdown_sequence(
            true,
            Duration::from_secs(1),
            async move {
                l1.lock().unwrap().push("stop");
            },
            move || l2.lock().unwrap().push("exit"),
        )
        .await;
        assert!(ran, "Finalisierung soll ausgefuehrt werden");
        assert_eq!(*log.lock().unwrap(), vec!["stop", "exit"]);
    }

    #[tokio::test]
    async fn exits_even_when_server_not_running() {
        // "Server nicht laufend" ist im echten Code ein Ok-Stop; hier tut der Stop-Future nichts.
        let exited = Arc::new(AtomicUsize::new(0));
        let e = exited.clone();
        let ran = finalize_shutdown_sequence(
            true,
            Duration::from_secs(1),
            async move { /* no-op: Server war nicht aktiv */ },
            move || {
                e.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert!(ran);
        assert_eq!(exited.load(Ordering::SeqCst), 1, "Exit auch ohne laufenden Server");
    }

    #[tokio::test]
    async fn double_call_does_nothing() {
        // proceed == false (zweiter invoke / Doppel-X) → weder Stop noch Exit.
        let stop = Arc::new(AtomicUsize::new(0));
        let exit = Arc::new(AtomicUsize::new(0));
        let s = stop.clone();
        let e = exit.clone();
        let ran = finalize_shutdown_sequence(
            false,
            Duration::from_secs(1),
            async move {
                s.fetch_add(1, Ordering::SeqCst);
            },
            move || {
                e.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert!(!ran);
        assert_eq!(stop.load(Ordering::SeqCst), 0, "kein zweiter Server-Stop");
        assert_eq!(exit.load(Ordering::SeqCst), 0, "kein zweiter Exit");
    }

    #[tokio::test]
    async fn hanging_stop_times_out_then_exits() {
        // Haengender Server-Stop → Timeout greift → Exit passiert trotzdem, ohne lange zu warten.
        let exit = Arc::new(AtomicUsize::new(0));
        let e = exit.clone();
        let start = Instant::now();
        let ran = finalize_shutdown_sequence(
            true,
            Duration::from_millis(50),
            std::future::pending::<()>(), // Stop, der NIE fertig wird
            move || {
                e.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert!(ran);
        assert_eq!(exit.load(Ordering::SeqCst), 1, "Exit trotz haengendem Stop");
        assert!(start.elapsed() >= Duration::from_millis(50), "Timeout muss abgelaufen sein");
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "Exit darf nicht auf den haengenden Stop warten"
        );
    }

    #[tokio::test]
    async fn exit_called_exactly_once() {
        let exit = Arc::new(AtomicUsize::new(0));
        let e = exit.clone();
        finalize_shutdown_sequence(
            true,
            Duration::from_secs(1),
            async move {},
            move || {
                e.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(exit.load(Ordering::SeqCst), 1, "Exit-Callback genau einmal");
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// M5-B — Native WebView2 Reload-Accelerator-Bridge (F5 / Ctrl+R)
// ═══════════════════════════════════════════════════════════════════════════
//
// Ausgangslage (empirisch belegt in M5-A1): Ein reiner JS-`keydown`-Interceptor mit
// preventDefault() kann den nativen WebView2-Reload NICHT verhindern — WebView2 feuert den
// Reload-Accelerator auf COM-Ebene, bevor/statt der DOM-keydown das Frontend erreicht.
//
// Loesung (gezielt, NICHT global): Auf dem ICoreWebView2Controller einen AcceleratorKeyPressed-
// Handler registrieren. NUR fuer F5 und Ctrl+R setzen wir SetHandled(true) → der native Reload
// unterbleibt. Danach melden wir den Reload-Wunsch als Tauri-Event ans Frontend, das den
// bestehenden M5-Flow faehrt (Sync pausieren → abwarten → durabel speichern → kontrolliert
// reloaden). Alle anderen Accelerator (Ctrl+F, Ctrl+P, F12, Zoom, …) bleiben voellig unberuehrt.

// Event-Name — muss exakt mit src/App.tsx (NATIVE_RELOAD_EVENT) uebereinstimmen.
#[cfg(windows)]
const NATIVE_RELOAD_EVENT: &str = "m5-native-reload-requested";

// Windows Virtual-Key-Codes (nur die fuer die Reload-Klassifikation benoetigten).
#[cfg(windows)]
const VK_F5_CODE: u32 = 0x74; // VK_F5
#[cfg(windows)]
const VK_R_CODE: u32 = 0x52; // 'R'

/// Reine, testbare Klassifikation: Ist dieses native Tastenereignis ein Reload-Accelerator
/// (F5 oder Ctrl+R), den wir abfangen und durch den M5-Flow leiten wollen?
///
/// Bewusste Entscheidungen (dokumentiert):
///   F5 (auch Ctrl+F5 / Shift+F5)  → true   — Hard-Reload ist ebenfalls ein Reload
///   Ctrl+R / Ctrl+Shift+R         → true   — Shift = Hard-Reload, trotzdem ein Reload
///   R ohne Ctrl                   → false
///   Ctrl+F / Ctrl+P / F3 / F12    → false  — kein Reload, unberuehrt lassen
///   Alt+irgendetwas               → false  — System-/Menue-Kombinationen nie abfangen
///   KeyUp                         → false  — nur der KeyDown loest aus
#[cfg(windows)]
fn is_reload_accelerator(
    virtual_key: u32,
    is_key_down: bool,
    ctrl: bool,
    alt: bool,
    _shift: bool,
) -> bool {
    if !is_key_down {
        return false;
    }
    if alt {
        return false;
    }
    if virtual_key == VK_F5_CODE {
        return true;
    }
    if virtual_key == VK_R_CODE && ctrl {
        return true;
    }
    false
}

#[cfg(windows)]
mod reload_bridge {
    use super::{is_reload_accelerator, NATIVE_RELOAD_EVENT};
    use tauri::{AppHandle, Emitter, WebviewWindow};
    use webview2_com::AcceleratorKeyPressedEventHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
        COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN, COREWEBVIEW2_PHYSICAL_KEY_STATUS,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VIRTUAL_KEY, VK_CONTROL, VK_MENU, VK_SHIFT,
    };

    // GetKeyState: High-Bit (0x8000) gesetzt = Taste ist aktuell gedrueckt.
    #[inline]
    fn key_is_down(vk: VIRTUAL_KEY) -> bool {
        (unsafe { GetKeyState(vk.0 as i32) } as u16 & 0x8000) != 0
    }

    /// Registriert den AcceleratorKeyPressed-Handler auf dem Main-Webview-Controller.
    /// Der Handler laeuft auf dem Webview-(UI-)Thread. add_AcceleratorKeyPressed haelt den
    /// Handler per AddRef fuer die gesamte Controller-Lebenszeit am Leben — der Token wird nur
    /// zum spaeteren Entfernen gebraucht und hier bewusst verworfen. Fehler werden geloggt
    /// (kein unwrap/Panic), damit die App auch ohne Bruecke normal startet.
    pub fn install(window: &WebviewWindow, app: AppHandle) {
        let res = window.with_webview(move |pw| {
            let controller = pw.controller();
            let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else { return Ok(()) };

                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                unsafe { args.KeyEventKind(&mut kind)? };
                let mut virtual_key: u32 = 0;
                unsafe { args.VirtualKey(&mut virtual_key)? };

                let is_key_down = kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    || kind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN;
                let ctrl = key_is_down(VK_CONTROL);
                let alt = key_is_down(VK_MENU);
                let shift = key_is_down(VK_SHIFT);

                if is_reload_accelerator(virtual_key, is_key_down, ctrl, alt, shift) {
                    // 1) Nativen Browser-Reload unterdruecken — das ist der eigentliche Fix.
                    unsafe { args.SetHandled(true)? };
                    // 2) Auto-Repeat (gehaltene Taste) erzeugt KEINE zweite Kette: nur beim ersten
                    //    KeyDown ein Event senden. WasKeyDown == true → Wiederholung → nichts senden.
                    let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                    unsafe { args.PhysicalKeyStatus(&mut status)? };
                    if !status.WasKeyDown.as_bool() {
                        // 3) Reload-Wunsch ans Frontend (M5-Flow entscheidet ueber den Reload).
                        let _ = app.emit(NATIVE_RELOAD_EVENT, ());
                    }
                }
                Ok(())
            }));

            let mut token: i64 = 0;
            match unsafe { controller.add_AcceleratorKeyPressed(&handler, &mut token) } {
                Ok(()) => eprintln!("[m5-reload-bridge] installed — F5/Ctrl+R are controlled"),
                Err(e) => eprintln!("[m5-reload-bridge] add_AcceleratorKeyPressed failed: {e:?}"),
            }
        });
        if let Err(e) = res {
            eprintln!("[m5-reload-bridge] with_webview failed: {e:?}");
        }
    }
}

#[cfg(all(test, windows))]
mod reload_bridge_tests {
    use super::is_reload_accelerator;

    // Virtual-Key-Codes fuer die Testfaelle.
    const VK_F5: u32 = 0x74;
    const VK_R: u32 = 0x52;
    const VK_F: u32 = 0x46;
    const VK_P: u32 = 0x50;
    const VK_F3: u32 = 0x72;
    const VK_F12: u32 = 0x7B;

    #[test]
    fn f5_keydown_is_reload() {
        assert!(is_reload_accelerator(VK_F5, true, false, false, false));
    }

    #[test]
    fn ctrl_r_keydown_is_reload() {
        assert!(is_reload_accelerator(VK_R, true, true, false, false));
    }

    #[test]
    fn ctrl_shift_r_is_reload() {
        // Ctrl+Shift+R (Hard-Reload) wird bewusst ebenfalls als Reload behandelt.
        assert!(is_reload_accelerator(VK_R, true, true, false, true));
    }

    #[test]
    fn ctrl_f5_is_reload() {
        // Ctrl+F5 (Hard-Reload) ebenfalls Reload.
        assert!(is_reload_accelerator(VK_F5, true, true, false, false));
    }

    #[test]
    fn r_without_ctrl_is_not_reload() {
        assert!(!is_reload_accelerator(VK_R, true, false, false, false));
    }

    #[test]
    fn ctrl_f_is_not_reload() {
        assert!(!is_reload_accelerator(VK_F, true, true, false, false));
    }

    #[test]
    fn ctrl_p_is_not_reload() {
        assert!(!is_reload_accelerator(VK_P, true, true, false, false));
    }

    #[test]
    fn f3_is_not_reload() {
        assert!(!is_reload_accelerator(VK_F3, true, false, false, false));
    }

    #[test]
    fn f12_is_not_reload() {
        assert!(!is_reload_accelerator(VK_F12, true, false, false, false));
    }

    #[test]
    fn keyup_is_never_reload() {
        // Gleiche Tasten, aber KeyUp → nie ausloesen (nur KeyDown loest aus).
        assert!(!is_reload_accelerator(VK_F5, false, false, false, false));
        assert!(!is_reload_accelerator(VK_R, false, true, false, false));
    }

    #[test]
    fn alt_combinations_are_never_reload() {
        // Alt+R / Alt+F5 → nie abfangen (System-/Menuekombination).
        assert!(!is_reload_accelerator(VK_R, true, true, true, false));
        assert!(!is_reload_accelerator(VK_F5, true, false, true, false));
    }

    #[test]
    fn repeat_same_state_stays_deterministic() {
        // Repeat-Unterdrueckung passiert im nativen Handler (WasKeyDown), nicht im Klassifikator:
        // fuer denselben Tastenzustand bleibt die Klassifikation deterministisch true.
        assert!(is_reload_accelerator(VK_R, true, true, false, false));
        assert!(is_reload_accelerator(VK_R, true, true, false, false));
    }
}

// ── MEDIA-04A-2A — guarded media command bridge ──────────────────────────────
// Thin wrappers over `media::ingest::MediaIngestService`. They resolve the
// production media root (`<app_data_dir>/media`) and delegate; all real logic,
// durability and idempotency live in the tested service. No UI calls these yet,
// and no SQL.js metadata is written. Errors are mapped to their stable public
// code string (no path/OS detail leaks to JS). Image bytes travel as `Vec<u8>`
// (never a base64 string and never a free source path); over IPC this currently
// serializes as a byte array — a raw-body transport is a later optimization when
// the UI wires these in (04A-2B/04A-3).

// MEDIA-04A-2A-R2 — return the shared, process-scoped ingest service. All 5
// command handlers reach the service through this helper, so they observe the
// same identity_locks registry and their per-(scope, id) serialisation
// actually stacks up. Previously this built a fresh service per call, which
// meant no two handlers ever shared a lock.
fn media_ingest_service(
    state: &tauri::State<'_, AppHandleState>,
) -> Arc<media::ingest::MediaIngestService> {
    state.media_ingest.clone()
}

#[tauri::command]
fn media_prepare_stock_image(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    ingest_request_id: String,
    request_hash: String,
    image_bytes: Vec<u8>,
    original_name: Option<String>,
    // BILDSPEICHER — Größenklasse (`standard` | `main60` | `main30`); fehlt sie, gilt `standard`.
    size_profile: Option<String>,
) -> Result<media::ingest::PrepareResult, String> {
    // IPC boundary guard: refuse oversized uploads before allocating a service,
    // touching the media root or handing bytes to the image decoder. The same
    // ceiling is re-checked inside `prepare`, so any code path that bypasses
    // this wrapper still fails safe.
    if image_bytes.len() > media::ingest::MAX_INGEST_INPUT_BYTES {
        return Err("MEDIA_INGEST_INPUT_TOO_LARGE".to_string());
    }
    let profile = media::SizeProfile::from_wire(size_profile.as_deref()).map_err(|e| e.code().to_string())?;
    let svc = media_ingest_service(&state);
    svc.prepare_profiled(
        &tenant_scope,
        &ingest_request_id,
        &request_hash,
        &image_bytes,
        original_name.as_deref(),
        profile,
    )
    .map_err(|e| e.code().to_string())
}

/// BILDSPEICHER — ein gespeichertes Bild in kleinerer Fassung neu kodieren (Migration bestehender
/// Bilder, Generation n+1). `publish = false` ist der Probelauf: nur messen, nichts schreiben.
/// Liest die Quelle verifiziert, schreibt die neue Datei inhaltsadressiert + atomar und liest sie
/// verifiziert zurück; die alte Datei wird nie angefasst. Die DB-Zeilen schreibt der Renderer.
/// Läuft neben dem Hauptfaden: Dekodieren + Leiter kosten pro Bild einige hundert Millisekunden.
#[tauri::command]
async fn media_recompress_stored(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    source_hash: String,
    source_extension: String,
    rendition: String,
    max_bytes: u32,
    publish: bool,
    publish_only_below: Option<u32>,
) -> Result<media::recompress::RecompressResult, String> {
    let r = media::recompress::rendition_from_wire(&rendition).map_err(|e| e.code().to_string())?;
    let svc = media_ingest_service(&state);
    tauri::async_runtime::spawn_blocking(move || {
        media::recompress::recompress_stored(
            &svc, &tenant_scope, &source_hash, &source_extension, r, max_bytes as usize, publish,
            publish_only_below.map(|v| v as usize),
        )
        .map_err(|e| e.code().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── SINGLE-PC-STORAGE-I2 §14 A — free space on the volume that holds the database ────────────
//
// Compaction writes the compacted copy to a temp file NEXT TO the database and renames it into
// place, so both files exist at the moment of the rename. Without this the operator only learns the
// volume is full after a multi-minute VACUUM, from an error that names a temp path rather than the
// cause. The persist path protects the data either way (temp → verify → rename); this only makes
// the refusal early and legible.
//
// SINGLE-PC-STORAGE-I2A §1 — this probe is FAIL-CLOSED. An unanswerable probe returns an error, not
// a shrug: "we could not determine free space, so we ran the operation that needs it anyway" is the
// reasoning that turns a full disk into a failed write. The write path is still hardened separately
// (temp → verify → rename), but the two are independent lines, not substitutes for each other.
#[cfg(windows)]
pub(crate) fn volume_free_bytes(path: &std::path::Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free_to_caller: u64 = 0;
    // SAFETY: `wide` is a NUL-terminated UTF-16 buffer that outlives the call, and the out-pointer
    // refers to a live local. The other two out-params are genuinely optional in this API.
    let r = unsafe {
        windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            windows::core::PCWSTR(wide.as_ptr()),
            Some(&mut free_to_caller),
            None,
            None,
        )
    };
    r.ok().map(|_| free_to_caller)
}

#[cfg(not(windows))]
pub(crate) fn volume_free_bytes(_path: &std::path::Path) -> Option<u64> {
    None
}

/// The stable code the frontend maps to a refusal. One string, so the UI text and the gate agree.
const ERR_FREE_SPACE_UNAVAILABLE: &str = "STORAGE_FREE_SPACE_UNAVAILABLE";

/// SINGLE-PC-STORAGE-I2A §3 — verify owner credentials, and nothing else.
///
/// The compaction gate previously borrowed `list_restore_snapshots` for its owner check. That call
/// really does verify the owner (it runs the same `authorize_owner` primitive), but the verification
/// was a side effect of listing backups — a future change to what listing requires would silently
/// change what compaction requires. This exposes the primitive directly so the auth contract is the
/// contract, not a by-product. It returns nothing on success: no role, no id, no listing.
#[tauri::command]
fn verify_owner_credentials(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<(), String> {
    let (conn, _id) = open_config_db(&state.server)?;
    sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
        .map(|_| ())
        .map_err(|code| code.to_string())
}

// ── DATA-ROOT-B1a — die Erstlauf-Weiche ─────────────────────────────────────

/// Steht dieser Start noch vor der Entscheidung?
///
/// Reine Auskunft: liest den verwalteten Zustand, fasst nichts an. Der Renderer fragt das, BEVOR er
/// seine Datenbank anlegt — genau deshalb darf diese Antwort nichts erzeugen.
#[tauri::command]
fn first_run_pending(app: tauri::AppHandle) -> bool {
    app.try_state::<FirstRunState>().is_some()
}

/// `Set up new installation` — die bewusste Antwort auf die Weiche.
///
/// Ruft die kanonische Bootstrap-Primitive auf (dieselbe, die der Resolver immer benutzt hat) und
/// sonst nichts: eine neue Kennung, Marker und Locator in der bewaehrten Reihenfolge. Danach muss
/// der Prozess neu starten — erst der naechste Start ist eine gewoehnliche Installation und bringt
/// Datenbank, Server und Worker hoch.
///
/// Einfachausfuehrung: zwei schnelle Klicks duerfen keine zweite Wurzel anlegen. Der Wachposten ist
/// hier, im Kern, nicht in der Oberflaeche — und die Primitive selbst schreibt ohnehin nie ueber
/// eine bestehende Registrierung.
#[tauri::command]
fn first_run_setup_new(state: tauri::State<'_, FirstRunState>) -> Result<String, String> {
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("FIRST_RUN_SETUP_ALREADY_RUNNING".to_string());
    }
    let out = data_root::setup_new_installation(&state.control_dir)
        .map(|r| r.root_id().to_string())
        .map_err(|e| format!("{}: {}", e.code(), e.message(None)));
    // Erfolg heisst: dieser Prozess ist fertig, der naechste uebernimmt. Bei einem Fehlschlag darf
    // es der Benutzer noch einmal versuchen.
    if out.is_err() {
        state.busy.store(false, Ordering::SeqCst);
    }
    out
}

/// `Recover existing data location` — den gewaehlten Ordner ansehen, ohne ihn anzufassen.
///
/// Reine Auskunft fuer den Bildschirm: was stimmt, was fehlt. Was hier herauskommt, ist KEINE
/// Erlaubnis — die Uebernahme prueft alles selbst noch einmal.
#[tauri::command]
fn first_run_validate_candidate(
    state: tauri::State<'_, FirstRunState>,
    path: String,
) -> Result<data_root_adopt::CandidateFacts, String> {
    data_root_adopt::validate_candidate(std::path::Path::new(&path), &state.control_dir)
        .map_err(|e| e.code())
}

/// Den gewaehlten Ordner uebernehmen.
///
/// Prueft ihn vollstaendig NOCH EINMAL, verlangt die echte Anmeldung des Eigentuemers gegen die
/// Server-Datenbank genau dieses Ordners und schreibt erst dann den Locator — die einzige Mutation
/// dieses Weges, und sie liegt auf dem neuen C:, nicht im Datenort. Danach muss der Prozess neu
/// starten.
///
/// Einfachausfuehrung teilt sich denselben Wachposten wie die Neuinstallation: aus einem leeren
/// Rechner wird genau einmal etwas — entweder eine neue Installation oder eine uebernommene, nie
/// beides und nie zwei.
#[tauri::command]
fn first_run_adopt(
    state: tauri::State<'_, FirstRunState>,
    path: String,
    email: String,
    password: String,
) -> Result<data_root_adopt::CandidateFacts, String> {
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("FIRST_RUN_SETUP_ALREADY_RUNNING".to_string());
    }
    let out = data_root_adopt::adopt(
        std::path::Path::new(&path),
        &state.control_dir,
        &email,
        &password,
    )
    .map_err(|e| e.code());
    if out.is_err() {
        state.busy.store(false, Ordering::SeqCst);
    }
    out
}

#[tauri::command]
fn storage_free_bytes(state: tauri::State<'_, AppHandleState>) -> Result<u64, String> {
    // DATA-ROOT-I1 — the data root itself, where `lataif.db` and its temp file live. Free space is a
    // property of the volume, so this is the volume the save has to fit on. Previously derived as
    // `mobile_staging_root.parent()`, which was a second answer to the same question.
    volume_free_bytes(state.data_root.path()).ok_or_else(|| ERR_FREE_SPACE_UNAVAILABLE.to_string())
}

#[tauri::command]
fn media_commit_stock_image(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    ingest_request_id: String,
    request_hash: String,
) -> Result<media::ingest::CommitResult, String> {
    let svc = media_ingest_service(&state);
    svc.commit(&tenant_scope, &ingest_request_id, &request_hash)
        .map_err(|e| e.code().to_string())
}

#[tauri::command]
fn media_abort_stock_image(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    ingest_request_id: String,
) -> Result<media::ingest::AbortResult, String> {
    let svc = media_ingest_service(&state);
    svc.abort(&tenant_scope, &ingest_request_id)
        .map_err(|e| e.code().to_string())
}

#[tauri::command]
fn media_read_verified(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    hash: String,
    extension: String,
) -> Result<media::ingest::MediaBytes, String> {
    // MEDIA-S1 — JSON (number[]) only for small renditions; originals go through the raw read.
    media::raw_transport::json_read_allowed(&extension).map_err(|e| e.to_string())?;
    let svc = media_ingest_service(&state);
    svc.read(&tenant_scope, &hash, &extension)
        .map_err(|e| e.code().to_string())
}

// MEDIA-S1 — the binary path (Tauri 2 `tauri::ipc`): bytes travel raw, never as a JSON `number[]`.
// Read: the verified bytes come back as an ArrayBuffer. Write: a byte-exact ORIGINAL (a document)
// arrives as a raw request body with its metadata in headers. Neither writes a business row; no
// writer calls the upload yet (documents come in S5).
#[tauri::command]
fn media_read_verified_raw(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    hash: String,
    extension: String,
) -> Result<tauri::ipc::Response, String> {
    let svc = media_ingest_service(&state);
    let m = svc.read(&tenant_scope, &hash, &extension).map_err(|e| e.code().to_string())?;
    Ok(tauri::ipc::Response::new(m.bytes))
}

#[tauri::command]
fn media_publish_original(
    state: tauri::State<'_, AppHandleState>,
    request: tauri::ipc::Request<'_>,
) -> Result<media::raw_transport::OriginalDescriptor, String> {
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => Some(b.as_slice()),
        tauri::ipc::InvokeBody::Json(_) => None,
    };
    let headers = request.headers();
    let up = media::raw_transport::parse_original_upload(
        |name| headers.get(name).and_then(|v| v.to_str().ok()).map(|s| s.to_string()),
        body,
    )
    .map_err(|e| e.to_string())?;
    let svc = media_ingest_service(&state);
    media::raw_transport::store_original(svc.media_root(), &up).map_err(|e| e.code().to_string())
}

/// MEDIA-DOCUMENTS §3 — „liegt dieses Dokument wirklich so im Speicher?"
///
/// Der Geschaeftsbefehl braucht den Nachweis, nicht die Bytes. Die Datei wird in Stuecken gelesen
/// und geprueft (Groesse, fuehrende Bytes, Inhalt-Hash); zurueck kommt nur ihre Beschreibung. Ein
/// vollstaendiges Einlesen waere genau die Belegung, die dieser Weg vermeiden soll.
#[tauri::command]
fn media_stat_original(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    hash: String,
    extension: String,
) -> Result<serde_json::Value, String> {
    let svc = media_ingest_service(&state);
    let s = media::storage::stat_verified_original(svc.media_root(), &tenant_scope, &hash, &extension)
        .map_err(|e| e.code().to_string())?;
    Ok(serde_json::json!({
        "storage_key": s.storage_key,
        "byte_size": s.byte_size,
        "mime_type": s.mime_type,
        "content_kind": s.content_kind,
        "extension": s.extension,
    }))
}

#[tauri::command]
fn media_recover_ingests(
    state: tauri::State<'_, AppHandleState>,
) -> Result<Vec<media::ingest::RecoveryOutcome>, String> {
    let svc = media_ingest_service(&state);
    svc.recover().map_err(|e| e.code().to_string())
}

/// OWNER-WARTUNG — nur lesend: hält das Ingest-Journal für diese Anfrage noch einen Eintrag oder eine
/// Temp-Datei? (Abbruch überholter Edit-Pläne: nur wenn nichts mehr vorhanden ist.)
#[tauri::command]
fn media_ingest_journal_present(
    state: tauri::State<'_, AppHandleState>,
    tenant_scope: String,
    ingest_request_id: String,
) -> Result<bool, String> {
    let svc = media_ingest_service(&state);
    svc.journal_entry_present(&tenant_scope, &ingest_request_id)
        .map_err(|e| e.code().to_string())
}

/// WARTUNGSMODUS (Owner-Wartung, z. B. Bildmigration): der Server weist verändernde Aufträge von PC2 und
/// vom Handy mit 503 `MAINTENANCE_ACTIVE` ab. Nur im Speicher — ein Neustart beendet ihn.
/// Wurzelgebunden: nur ein Primary mit Datenort hat einen Server, den der Wartungsmodus betrifft.
#[tauri::command]
fn maintenance_mode_set(
    _state: tauri::State<'_, AppHandleState>,
    active: bool,
    reason: Option<String>,
) -> Result<(), String> {
    maintenance::set(active, reason.as_deref().unwrap_or(""));
    eprintln!("[maintenance] mode {}", if active { "ON" } else { "OFF" });
    Ok(())
}

#[tauri::command]
fn maintenance_mode_status(_state: tauri::State<'_, AppHandleState>) -> serde_json::Value {
    serde_json::json!({ "active": maintenance::is_active(), "reason": maintenance::reason() })
}

/// Wartungsprotokoll: eine JSON-Zeile an `<Datenordner>/maintenance-logs/<name>.jsonl` anhängen.
#[tauri::command]
fn maintenance_log_append(app_handle: tauri::AppHandle, name: String, line: String) -> Result<(), String> {
    let root = data_root_of(&app_handle)?;
    maintenance::append_log(&root, &name, &line)
}

// ── MOBILE-04B2A2 — internal mobile-upload claim/handoff bridge ───────────────
// INTERNAL Tauri commands ONLY — no HTTP route, no `mobile_page.rs` change, no legacy /sync/push
// touch. The JS/WebView drain worker uses these to lease one `accepted` upload job, hand its
// verified images to createProductWithMedia, then mark the same job `ready`. The trusted scope is
// ALWAYS the fixed desktop identity (server constants + the seeded `self-desktop` principal) — never
// a JS-supplied tenant/branch/user. A fresh connection to the same server DB (WAL) reaches the
// inbox; a busy DB surfaces as a Retryable the worker re-drives.
#[allow(dead_code)]
const MOBILE_TRUSTED_TENANT: &str = "tenant-1";
#[allow(dead_code)]
const MOBILE_TRUSTED_BRANCH: &str = "branch-main";

// MOBILE-04B2A6-I1 — RUNTIME ACTIVATION (scope-gated). The canonical runtime source of the
// (tenant, branch) scope now exists (v0014 `mobile_runtime_scope`, owner-configured — MOBILE-04B2A3/A5),
// so the gate is evidence-driven instead of a hard compile-time block. It reads the FRESH active binding
// for THIS install (the SSOT, install-derived `server_instance_id`) and opens ONLY when there is an
// active binding whose (tenant, branch, binding_revision) EXACTLY matches the caller's expectation.
// Missing / unconfigured / stale / mismatched → fail closed with `ERR_RUNTIME_SCOPE_REVISION_CONFLICT`,
// BEFORE any claim / prepare / status mutation. This is a fail-fast PRE-check; the authoritative fence
// still runs INSIDE each mutation's BEGIN IMMEDIATE tx (unchanged `*_fenced` cores), so a rebind that
// lands between this read and the write is still caught there. In production the binding is unconfigured
// until an owner explicitly configures it, so every command stays blocked and nothing is processed.
fn mobile_runtime_gate(
    conn: &rusqlite::Connection,
    scope: &sync::mobile_runtime_scope::RuntimeScopeExpectation,
) -> Result<(), String> {
    sync::mobile_runtime_scope::fence_runtime_scope(
        conn,
        &scope.server_instance_id,
        scope.binding_revision,
        &scope.tenant_id,
        &scope.branch_id,
    )
    .map_err(|e| e.to_string())
}

// A per-JOB trusted identity: the fixed desktop tenant/branch + the ORIGIN user the job carries
// (supplied by JS from the ClaimGrant, but only ever effective together with a matching claim token,
// so a forged origin user resolves no claim row and writes nothing). NEVER `self-desktop` — that is
// the worker/claimant principal, not the uploader.
// MOBILE-04B2A4 — build the caller's expected runtime scope for the transactional fence. The
// server_instance_id is the install id (server-derived), never from the caller.
#[allow(dead_code)]
fn mobile_scope_expectation(install_id: String, binding_revision: i64, tenant_id: String, branch_id: String) -> sync::mobile_runtime_scope::RuntimeScopeExpectation {
    sync::mobile_runtime_scope::RuntimeScopeExpectation { server_instance_id: install_id, binding_revision, tenant_id, branch_id }
}

#[allow(dead_code)]
fn mobile_job_trusted(origin_authenticated_user_id: &str) -> sync::mobile_upload::TrustedUploadContext {
    sync::mobile_upload::TrustedUploadContext {
        tenant_id: MOBILE_TRUSTED_TENANT.to_string(),
        branch_id: MOBILE_TRUSTED_BRANCH.to_string(),
        authenticated_user_id: origin_authenticated_user_id.to_string(),
    }
}
#[allow(dead_code)]
fn mobile_lease_until(now: chrono::DateTime<chrono::Utc>, lease_seconds: i64) -> String {
    (now + chrono::Duration::seconds(lease_seconds.clamp(1, 3600))).to_rfc3339()
}

// MOBILE-04B2A3-R1 §3 — every internal mobile MUTATION wrapper now logically requires the caller's
// expected (binding_revision, tenant, branch) and passes the server-side revision fence BEFORE it
// mutates. `server_instance_id` is ALWAYS derived server-side from the install id (open_config_db) —
// never taken from the caller — and the fence reads the SSOT itself. The commands stay unregistered,
// so this is a fully-tested internal guard, not a runtime activation. (The JS bridge does not invoke
// these — the drain fences JS-side on fresh evidence — so no renderer supplies these expectations.)
#[allow(dead_code)]
#[tauri::command]
fn mobile_upload_claim(
    state: tauri::State<'_, AppHandleState>,
    claimant_instance_id: String,
    lease_seconds: i64,
    expected_binding_revision: i64,
    expected_tenant_id: String,
    expected_branch_id: String,
) -> Result<Option<sync::mobile_upload::ClaimGrant>, String> {
    let (mut conn, install_id) = open_config_db(&state.server)?;
    // MOBILE-04B2A4 §1 — the scope fence is now coupled INSIDE the mutation's IMMEDIATE tx (no
    // separate pre-SELECT), so a concurrent owner rebind cannot slip between check and mutation.
    let scope = mobile_scope_expectation(install_id, expected_binding_revision, expected_tenant_id, expected_branch_id);
    // MOBILE-04B2A6-I1 — evidence-driven gate: fail closed unless an active binding EXACTLY matches the
    // caller's scope+revision. Runs before any claim/prepare/status mutation; the in-tx fence remains.
    mobile_runtime_gate(&conn, &scope)?;
    let now = chrono::Utc::now();
    let token = uuid::Uuid::new_v4().to_string();
    // Scope by the fixed desktop tenant/branch across ALL origin users; lease as the worker.
    sync::mobile_upload::claim_next_job_fenced(
        &mut conn, &scope, &state.mobile_staging_root, MOBILE_TRUSTED_TENANT, MOBILE_TRUSTED_BRANCH,
        &claimant_instance_id, &token, &mobile_lease_until(now, lease_seconds), &now.to_rfc3339(),
    )
    .map_err(|e| e.code().to_string())
}

/// Prepare ONE claimed image directly from staging via the EXISTING media ingest core, returning
/// only an opaque descriptor (main+thumbnail hash/size/dims + request hash). The raw bytes never
/// leave Rust — no data URL, no base64, no byte array crosses IPC. The create batch later commits +
/// links this prepared request by (scope, request_id, request_hash) with no bytes. Gated by the
/// active claim token / scope / origin user; a stale token or bad slot yields no descriptor.
#[allow(dead_code)]
#[tauri::command]
fn mobile_upload_prepare_image(
    state: tauri::State<'_, AppHandleState>,
    origin_authenticated_user_id: String,
    upload_event_id: String,
    claim_token: String,
    slot: i64,
    tenant_scope: String,
    expected_binding_revision: i64,
    expected_tenant_id: String,
    expected_branch_id: String,
    // BILDSPEICHER — Größenklasse des Artikels (aus seiner Kategorie); fehlt sie, gilt `standard`.
    size_profile: Option<String>,
) -> Result<media::ingest::PrepareResult, String> {
    let profile = media::SizeProfile::from_wire(size_profile.as_deref()).map_err(|e| e.code().to_string())?;
    let (mut conn, install_id) = open_config_db(&state.server)?;
    let scope = mobile_scope_expectation(install_id, expected_binding_revision, expected_tenant_id, expected_branch_id);
    // MOBILE-04B2A6-I1 — evidence-driven gate: fail closed unless an active binding EXACTLY matches the
    // caller's scope+revision. Runs before any claim/prepare/status mutation; the in-tx fence remains.
    mobile_runtime_gate(&conn, &scope)?;
    let trusted = mobile_job_trusted(&origin_authenticated_user_id);
    let now = chrono::Utc::now().to_rfc3339();
    // MOBILE-04B2A4 §3 — PHASE A: fence + claim/lease/job/provenance read under ONE IMMEDIATE tx.
    let p = sync::mobile_upload::claimed_image_for_prepare_fenced(
        &mut conn, &scope, &state.mobile_staging_root, &trusted, &upload_event_id, &claim_token, slot, &now,
    )
    .map_err(|e| e.code().to_string())?;
    // The prepared identity is SERVER-derived from the upload provenance — JS never supplies it.
    let prepare_request_id = sync::mobile_upload::prepare_request_id(
        &trusted, &upload_event_id, &p.entity_id, &p.payload_hash, slot, p.is_primary, &p.content_hash,
    );
    // BILDSPEICHER — eine andere Klasse ist eine andere Aufnahme: die Kennung bekommt die Klasse
    // dazu (nur außerhalb von `standard`, damit alte, schon vorbereitete Aufnahmen ihre Kennung
    // behalten). Sonst träfe eine nach dem Update wiederholte Vorbereitung auf das alte Journal mit
    // dem alten Hash und bliebe für immer im Konflikt hängen.
    let prepare_request_id = match profile {
        media::SizeProfile::Standard => prepare_request_id,
        p2 => media::sha256_hex(format!("{prepare_request_id}|{}", p2.wire()).as_bytes()),
    };
    let request_hash = media::ingest::canonical_request_hash_profiled(&tenant_scope, &p.bytes, profile);
    // PHASE B — media prepare under the deterministic, provenance-bound prepareRequestId.
    let prepared = media_ingest_service(&state)
        .prepare_profiled(&tenant_scope, &prepare_request_id, &request_hash, &p.bytes, None, profile)
        .map_err(|e| e.code().to_string())?;
    // PHASE C — before RELEASING the prepared descriptor to JS, re-run the fenced read in a fresh
    // IMMEDIATE tx: the binding revision/scope must be unchanged, the claim/lease/job still valid, and
    // the manifest slot's content hash identical. On any drift (incl. a rebind that committed during
    // Phase B) → ABORT the prepared artifact and return the typed conflict, never a stale descriptor.
    let recheck = sync::mobile_upload::claimed_image_for_prepare_fenced(
        &mut conn, &scope, &state.mobile_staging_root, &trusted, &upload_event_id, &claim_token, slot,
        &chrono::Utc::now().to_rfc3339(),
    );
    let stale = match &recheck { Ok(p2) => p2.content_hash != p.content_hash, Err(_) => true };
    if stale {
        // Best-effort abort of the prepared journal/artifact; a leftover is a recoverable orphan the
        // ingest recovery reconciles — never a foreign write and never a descriptor handed to JS.
        let _ = media_ingest_service(&state).abort(&tenant_scope, &prepare_request_id);
        return Err(sync::mobile_upload::ERR_SCOPE_REVISION_CONFLICT.to_string());
    }
    Ok(prepared)
}

// ── CENTRAL-C3C — die Bytes aus der neutralen Zwischenablage holen ─────────
//
// Nur der Primary-Renderer ruft das, und nur, waehrend er einen Fernauftrag ausfuehrt: er hat die
// Kennungen aus der Auftragsnutzlast und braucht die Bytes, um denselben Medienweg zu fahren, den
// ein Mensch an diesem Rechner faehrt. Es gibt hier keinen Pfad-Parameter: eine Kennung ist 64
// Hex-Zeichen, und was das nicht ist, wird abgewiesen, bevor daraus ein Dateiname wird.
#[tauri::command]
fn staging_media_read(
    state: tauri::State<'_, AppHandleState>,
    staging_id: String,
    tenant_id: String,
    branch_id: String,
    user_id: String,
) -> Result<serde_json::Value, String> {
    let root = state.data_root.command_staging_root();
    // Die drei Angaben stammen aus der GEPRUEFTEN Identitaet des Auftrags (der Umschlag, den Rust
    // selbst aus dem Token gebaut hat) — nicht aus der Nutzlast des Clients. Aus ihnen wird
    // derselbe Eigentuemerschluessel abgeleitet wie beim Ablegen; eine fremde Ablage ist damit
    // schlicht nicht vorhanden.
    let owner = sync::media_staging::owner_key(&tenant_id, &branch_id, &user_id);
    let bytes = sync::media_staging::read_staged(&root, &owner, &staging_id).map_err(|e| e.to_string())?;
    // Was ein Bild ist, entscheidet dieselbe Stelle wie ueberall — auch beim Herausgeben, denn
    // zwischen Ablegen und Abholen liegt eine Datei auf einer Platte.
    let accepted = sync::mobile_upload::accept_image_bytes_sniffed(&bytes)
        .map_err(|e| e.to_string())?;
    use base64::Engine;
    Ok(serde_json::json!({
        "mime": accepted.mime,
        "bytes": bytes.len(),
        "dataBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
    }))
}

// ── POST-PARITY R7B PP-12 — Belegbilder durch den EINEN Normalisierer ───────
//
// Ein Reparatur-, Altgold-, Ausweis-, Einkaufs- oder Auftragsfoto wird in seiner Zeile gespeichert.
// Bevor es dort landet, geht es durch `normalize_stock_image` (s. `media::record_image`): am Primary
// selbst ueber `media_normalize_record_image`, vom zweiten Rechner beim Abholen aus der Ablage ueber
// `staging_media_read_record` — dieselbe Pruefung, dieselbe Grenze, dasselbe Ergebnis. Beide laufen
// neben dem Hauptfaden (`spawn_blocking`): das Umrechnen eines grossen Fotos haelt das Fenster nicht an.
#[tauri::command]
async fn media_normalize_record_image(data_base64: String) -> Result<serde_json::Value, String> {
    use base64::Engine;
    // Vor dem Dekodieren: mehr als die groesste zulaessige Datei kann es nicht werden.
    if data_base64.len() > sync::mobile_upload::MAX_UPLOAD_IMAGE_BYTES / 3 * 4 + 8 {
        return Err(media::record_image::ERR_RECORD_IMAGE_TOO_LARGE.to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|_| "MEDIA_IMAGE_DECODE_FAILED".to_string())?;
    tauri::async_runtime::spawn_blocking(move || media::record_image::record_image_json(&bytes))
        .await
        .map_err(|e| e.to_string())?
}

/// Wie `staging_media_read`, aber das Foto kommt so heraus, wie es in der Zeile gespeichert wird.
#[tauri::command]
async fn staging_media_read_record(
    state: tauri::State<'_, AppHandleState>,
    staging_id: String,
    tenant_id: String,
    branch_id: String,
    user_id: String,
) -> Result<serde_json::Value, String> {
    let root = state.data_root.command_staging_root();
    let owner = sync::media_staging::owner_key(&tenant_id, &branch_id, &user_id);
    let bytes = sync::media_staging::read_staged(&root, &owner, &staging_id).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || media::record_image::record_image_json(&bytes))
        .await
        .map_err(|e| e.to_string())?
}

/// Nach einem gelungenen Auftrag sind die Bytes im Medienspeicher — die Ablage darf weg. Sie MUSS
/// es nicht: was liegen bleibt, verschwindet beim naechsten Start von selbst.
#[tauri::command]
fn staging_media_discard(
    state: tauri::State<'_, AppHandleState>,
    staging_id: String,
    tenant_id: String,
    branch_id: String,
    user_id: String,
) -> Result<(), String> {
    let root = state.data_root.command_staging_root();
    let owner = sync::media_staging::owner_key(&tenant_id, &branch_id, &user_id);
    sync::media_staging::discard_staged(&root, &owner, &staging_id).map_err(|e| e.to_string())
}

#[allow(dead_code)]
#[tauri::command]
fn mobile_upload_renew(
    state: tauri::State<'_, AppHandleState>,
    origin_authenticated_user_id: String,
    upload_event_id: String,
    claim_token: String,
    claimant_instance_id: String,
    lease_seconds: i64,
    expected_binding_revision: i64,
    expected_tenant_id: String,
    expected_branch_id: String,
) -> Result<bool, String> {
    let (mut conn, install_id) = open_config_db(&state.server)?;
    let scope = mobile_scope_expectation(install_id, expected_binding_revision, expected_tenant_id, expected_branch_id);
    // MOBILE-04B2A6-I1 — evidence-driven gate: fail closed unless an active binding EXACTLY matches the
    // caller's scope+revision. Runs before any claim/prepare/status mutation; the in-tx fence remains.
    mobile_runtime_gate(&conn, &scope)?;
    let now = chrono::Utc::now();
    sync::mobile_upload::renew_claim_fenced(
        &mut conn, &scope, &mobile_job_trusted(&origin_authenticated_user_id), &upload_event_id, &claim_token, &claimant_instance_id,
        &mobile_lease_until(now, lease_seconds), &now.to_rfc3339(),
    )
    .map_err(|e| e.code().to_string())
}

#[allow(dead_code)]
#[tauri::command]
fn mobile_upload_release(
    state: tauri::State<'_, AppHandleState>,
    origin_authenticated_user_id: String,
    upload_event_id: String,
    claim_token: String,
    expected_binding_revision: i64,
    expected_tenant_id: String,
    expected_branch_id: String,
) -> Result<bool, String> {
    let (mut conn, install_id) = open_config_db(&state.server)?;
    let scope = mobile_scope_expectation(install_id, expected_binding_revision, expected_tenant_id, expected_branch_id);
    // MOBILE-04B2A6-I1 — evidence-driven gate: fail closed unless an active binding EXACTLY matches the
    // caller's scope+revision. Runs before any claim/prepare/status mutation; the in-tx fence remains.
    mobile_runtime_gate(&conn, &scope)?;
    sync::mobile_upload::mark_retryable_fenced(&mut conn, &scope, &mobile_job_trusted(&origin_authenticated_user_id), &upload_event_id, &claim_token, &chrono::Utc::now().to_rfc3339())
        .map_err(|e| e.code().to_string())
}

/// MOBILE-QUEUE — a RETRYABLE failure of the job itself: back to `accepted` with attempt +1, the last
/// error code, and a next attempt not before the backoff. The time is the host clock — never the
/// phone's. Same claim-token/scope guard as `mobile_upload_release` (a stale claim changes nothing).
#[allow(dead_code)]
#[tauri::command]
fn mobile_upload_defer(
    state: tauri::State<'_, AppHandleState>,
    origin_authenticated_user_id: String,
    upload_event_id: String,
    claim_token: String,
    error_code: String,
    expected_binding_revision: i64,
    expected_tenant_id: String,
    expected_branch_id: String,
) -> Result<bool, String> {
    let (mut conn, install_id) = open_config_db(&state.server)?;
    let scope = mobile_scope_expectation(install_id, expected_binding_revision, expected_tenant_id, expected_branch_id);
    mobile_runtime_gate(&conn, &scope)?;
    sync::mobile_upload::mark_deferred_fenced(&mut conn, &scope, &mobile_job_trusted(&origin_authenticated_user_id), &upload_event_id, &claim_token, &error_code, &chrono::Utc::now().to_rfc3339())
        .map_err(|e| e.code().to_string())
}

#[allow(dead_code)]
#[tauri::command]
fn mobile_upload_mark_quarantined(
    state: tauri::State<'_, AppHandleState>,
    origin_authenticated_user_id: String,
    upload_event_id: String,
    claim_token: String,
    code: String,
    expected_binding_revision: i64,
    expected_tenant_id: String,
    expected_branch_id: String,
) -> Result<bool, String> {
    let (mut conn, install_id) = open_config_db(&state.server)?;
    let scope = mobile_scope_expectation(install_id, expected_binding_revision, expected_tenant_id, expected_branch_id);
    // MOBILE-04B2A6-I1 — evidence-driven gate: fail closed unless an active binding EXACTLY matches the
    // caller's scope+revision. Runs before any claim/prepare/status mutation; the in-tx fence remains.
    mobile_runtime_gate(&conn, &scope)?;
    sync::mobile_upload::mark_quarantined_claimed_fenced(&mut conn, &scope, &mobile_job_trusted(&origin_authenticated_user_id), &upload_event_id, &claim_token, &code, &chrono::Utc::now().to_rfc3339())
        .map_err(|e| e.code().to_string())
}

#[allow(dead_code)]
#[tauri::command]
fn mobile_upload_mark_ready(
    state: tauri::State<'_, AppHandleState>,
    origin_authenticated_user_id: String,
    upload_event_id: String,
    claim_token: String,
    entity_id: String,
    payload_hash: String,
    product_id: String,
    expected_binding_revision: i64,
    expected_tenant_id: String,
    expected_branch_id: String,
) -> Result<String, String> {
    let (mut conn, install_id) = open_config_db(&state.server)?;
    let scope = mobile_scope_expectation(install_id, expected_binding_revision, expected_tenant_id, expected_branch_id);
    // MOBILE-04B2A6-I1 — evidence-driven gate: fail closed unless an active binding EXACTLY matches the
    // caller's scope+revision. Runs before any claim/prepare/status mutation; the in-tx fence remains.
    mobile_runtime_gate(&conn, &scope)?;
    let outcome = sync::mobile_upload::mark_ready_fenced(
        &mut conn, &scope, &mobile_job_trusted(&origin_authenticated_user_id), &upload_event_id, &claim_token, &entity_id, &payload_hash, &product_id,
        &chrono::Utc::now().to_rfc3339(),
    )
    .map_err(|e| e.code().to_string())?;
    Ok(match outcome {
        sync::mobile_upload::ReadyOutcome::MarkedReady => "marked_ready",
        sync::mobile_upload::ReadyOutcome::AlreadyReady => "already_ready",
        sync::mobile_upload::ReadyOutcome::Rejected => "rejected",
    }
    .to_string())
}

// ── MOBILE-04B2A3 — canonical runtime-scope binding ─────────────────────────
//
// READ path (registered): report the active binding for THIS install as evidence, or
// `configured=false` when unbound. Reveals only the configured scope — no secret — and the JS gate
// must compare it, byte-for-byte, against the active auth/DB scope before it may ever claim.
#[tauri::command]
fn mobile_runtime_scope_evidence(
    state: tauri::State<'_, AppHandleState>,
) -> Result<sync::mobile_runtime_scope::RuntimeScopeEvidence, String> {
    let (conn, install_id) = open_config_db(&state.server)?;
    sync::mobile_runtime_scope::read_runtime_scope_evidence(&conn, &install_id)
        .map_err(|e| e.to_string())
}

// MOBILE-04B2A5-R1 §1 — OPTIONS read, OWNER-GATED. The data carries no password, but "not a secret"
// is not the same as "public to any renderer user": reading the install's server-config options is an
// owner action, so it goes through the SAME trusted owner path as configure (bcrypt via
// authorize_owner). A normal user's invoke() is denied server-side regardless of any UI visibility.
// The credentials are verified and dropped — never returned, logged, or stored.
#[tauri::command]
fn mobile_runtime_scope_options(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<sync::mobile_runtime_scope::RuntimeScopeOptions, String> {
    let (conn, install_id) = open_config_db(&state.server)?;
    sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    sync::mobile_runtime_scope::read_runtime_scope_options(&conn, &install_id)
        .map_err(|e| e.to_string())
}

// MOBILE-04B2A5 §3/§4 — CONFIGURE path, owner-gated, now REGISTERED behind a dedicated secure dialog
// (no window.prompt). The owner is verified against the SERVER DB (bcrypt) via `authorize_owner`,
// never trusted from the caller; a normal user's invoke() is denied. `configured_by` comes from the
// verified `OwnerAuth`, never the request body. The (tenant, branch) must exist in the server DB and
// belong together; the write runs in the A4 transactional fence (BEGIN IMMEDIATE, monotonic revision,
// exactly one active binding). Registering this does NOT activate the pipeline: the 6 mobile MUTATION
// commands stay unregistered and the JS worker stays blocked — configuring a scope emits zero claims.
#[tauri::command]
fn mobile_runtime_scope_configure(
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    tenant_id: String,
    branch_id: String,
) -> Result<sync::mobile_runtime_scope::RuntimeScopeEvidence, String> {
    let (mut conn, install_id) = open_config_db(&state.server)?;
    // Owner identity is verified against tenant-1/branch-main (the owner-of-record scope); the scope
    // BEING configured can be any valid (tenant, branch) — that is what decouples the binding from
    // the seed constants.
    let owner = sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    let now = chrono::Utc::now().to_rfc3339();
    sync::mobile_runtime_scope::configure_runtime_scope(
        &mut conn, &install_id, &tenant_id, &branch_id, &owner, &now,
    )
    .map_err(|e| e.to_string())
}

// ── MEDIA-04B2A12-U1 — production safe backup listing + owner-gated atomic restore ──────────────────
//
// These are the ONLY production entry points into the atomic restore. The renderer never supplies a
// filesystem path: `list_restore_snapshots` returns opaque ids (fully pre-checked, `complete` only) and
// `restore_snapshot` takes an id, re-resolves it against the canonical `<app_data_dir>/backups/` root, and
// re-validates before touching anything. The crash-injection surface (`restore_crashing`/`CrashAt`) is not
// compiled here and is never exposed. Server-DB checkpoint+close is done INTERNALLY (no separate command).

/// Owner-gated read-only listing of the safe, complete, pre-checked snapshots. Verified against the server
/// DB (bcrypt) like every sensitive Settings/owner action; reveals only opaque ids + dates/version/sizes —
/// never a path or any record content.
#[tauri::command]
fn list_restore_snapshots(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<Vec<media::restore::SnapshotSummary>, String> {
    let (conn, _id) = open_config_db(&state.server)?;
    sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
        .map_err(|code| code.to_string())?;
    drop(conn);
    let app_dir = data_root_of(&app_handle)?;
    media::restore::list_snapshots(&app_dir).map_err(|code| code.code().to_string())
}

/// RESTORE-SAFETY — owner-gated, READ-ONLY preview of what restoring one snapshot would change (records lost
/// or returning, gallery photos, files archived / filled in, space). Takes only an opaque `snapshotId`.
#[tauri::command]
fn preview_restore_snapshot(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    snapshot_id: String,
) -> Result<media::restore_preview::RestorePreview, String> {
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let app_dir = data_root_of(&app_handle)?;
    media::restore_preview::preview(&app_dir, &snapshot_id).map_err(|code| code.code().to_string())
}

/// Owner-gated SCHEDULE of a boot-time restore. There is NO command that mutates DB/media while the app
/// runs — the restore is applied by the boot path (DBs closed) after the controlled relaunch. Accepts ONLY
/// an opaque `snapshotId` (never a free path). Order:
///   1. verify the owner against the server DB (bcrypt) — a wrong owner is rejected BEFORE anything,
///   2. re-resolve the id to the canonical backups root + FULL pre-check (read-only),
///   3. durably record the pending-restore intent (temp→fsync→rename). NO DB/media mutation here.
/// The JS orchestrator quiesces the runtime and relaunches ONLY on the Ok returned here; on the next boot,
/// `execute_pending_restore` applies the swap and clears the intent exactly once.
#[tauri::command]
fn schedule_restore_snapshot(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    snapshot_id: String,
) -> Result<serde_json::Value, String> {
    // 0. a pending move outranks everything: no second boot-time operation may exist.
    reject_if_move_pending(&app_handle)?;
    // 1. owner gate (fresh connection, dropped immediately) — reject BEFORE writing any intent.
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    // 2+3. resolve + full pre-check + durable intent (no mutation). A traversal/foreign/incomplete id fails
    //      here with NO intent written and nothing touched.
    let app_dir = data_root_of(&app_handle)?;
    media::restore::schedule_restore(&app_dir, &snapshot_id)
        .map_err(|code| code.code().to_string())?;
    Ok(serde_json::json!({ "snapshotId": snapshot_id, "scheduled": true }))
}

/// Owner-gated SCHEDULE of a boot-time backup. There is NO command that snapshots the live process — a
/// consistent snapshot needs enforced quiescence, so the actual copy runs at BOOT (all DBs closed). This
/// only verifies the owner and writes a durable intent (id + createdAt + appVersion); the JS orchestrator
/// then durably flushes the frontend DB and relaunches. On the next boot `execute_pending_backup` publishes
/// the `complete` snapshot and clears the intent exactly once. No DB/media mutation here.
#[tauri::command]
fn schedule_backup_snapshot(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<serde_json::Value, String> {
    reject_if_move_pending(&app_handle)?;
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let app_dir = data_root_of(&app_handle)?;
    // ONE instant, two representations. `created_at` stays UTC because the snapshot list and the
    // retention prune order snapshots by comparing that string, and a mix of offsets would sort
    // lexicographically instead of chronologically. The folder NAME is the local rendering of the
    // same moment, with its offset spelled out — see `snapshot_id_for`.
    let taken = chrono::Utc::now();
    let now = taken.to_rfc3339();
    let id = media::backup::snapshot_id_for(taken.with_timezone(&chrono::Local).fixed_offset());
    let intent = media::backup::BackupIntent {
        id: id.clone(),
        created_at: now,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    };
    media::backup::write_backup_intent(&app_dir, &intent).map_err(|code| code.code().to_string())?;
    Ok(serde_json::json!({ "snapshotId": id, "scheduled": true }))
}

/// Owner-gated DRY-RUN of the temporary staging GC. Read-only: it NEVER deletes (the real deletion is
/// test/e2e-only and there is no automatic boot deletion). Returns the plan (staging-relative keys +
/// counts/sizes/reasons) — never an absolute path.
#[tauri::command]
fn staging_gc_dry_run(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<media::staging_gc::GcPlan, String> {
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let app_dir = data_root_of(&app_handle)?;
    // Read-only: includes mobile-staging blob liveness via the server DB (read-only). Never deletes.
    media::staging_gc::analyze_with_blobs(
        &app_dir,
        &state.server.db_path,
        media::staging_gc::DEFAULT_GRACE_SECS,
        media::staging_gc::now_secs(),
    )
    .map_err(|code| code.code().to_string())
}

// ── BACKUP-LOCATION — owner-configurable backup root ────────────────────────────────────────────────
// Snapshot creation and restore both resolve through `media::backup_location::resolve_root`, which reads
// the path persisted here. The renderer only ever passes a directory chosen via the native folder dialog
// (never a free text path); `set` validates + write-tests it before persisting (fail-closed).

/// Read-only display of the current backup root (no owner gate: a directory path is not a secret and the
/// Settings panel must render it without prompting). Returns the effective path, whether it is the
/// built-in default, and the default path (for the "reset to default" affordance).
#[tauri::command]
fn get_backup_location(
    app_handle: tauri::AppHandle,
) -> Result<media::backup_location::BackupLocationInfo, String> {
    let app_dir = data_root_of(&app_handle)?;
    Ok(media::backup_location::current(&app_dir))
}

/// OWNER-gated: choose a new backup root. Verifies the owner (bcrypt, server DB), then validates the path
/// is absolute, creates it if missing, and write-tests it — a disconnected/read-only drive is rejected
/// with a distinct code and NOTHING is persisted (no silent fallback). Only on success is the path stored
/// in the config DB. Existing snapshots in the previous location are left untouched. Returns the new
/// current location.
#[tauri::command]
fn set_backup_location(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    path: String,
) -> Result<media::backup_location::BackupLocationInfo, String> {
    let owner_id = {
        let (conn, _id) = open_config_db(&state.server)?;
        let owner = sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
        owner.user_id().to_string()
    };
    // validate + create + write-test + overlap-guard BEFORE persisting (fail-closed).
    let app_dir = data_root_of(&app_handle)?;
    let stored = media::backup_location::validate_and_prepare(&app_dir, &path)
        .map_err(|code| code.code().to_string())?;
    let now = chrono::Utc::now().to_rfc3339();
    // writable connection; init_database runs migrations so the v0016 table exists.
    let (conn, _id) = open_config_db(&state.server)?;
    media::backup_location::set_configured(&conn, &stored, &owner_id, &now)
        .map_err(|code| code.code().to_string())?;
    drop(conn);
    Ok(media::backup_location::current(&app_dir))
}

/// OWNER-gated reset to the built-in default (deletes the configured row). Existing snapshots in any
/// custom location are left untouched.
#[tauri::command]
fn reset_backup_location(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<media::backup_location::BackupLocationInfo, String> {
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let (conn, _id) = open_config_db(&state.server)?;
    media::backup_location::clear_configured(&conn).map_err(|code| code.code().to_string())?;
    drop(conn);
    let app_dir = data_root_of(&app_handle)?;
    Ok(media::backup_location::current(&app_dir))
}

/// Open the effective backup root in the OS file manager (best-effort). No owner gate (opens a folder the
/// owner already configured). Creates the folder if missing so "open" always lands somewhere sensible.
#[tauri::command]
fn open_backup_location(app_handle: tauri::AppHandle) -> Result<(), String> {
    let app_dir = data_root_of(&app_handle)?;
    let root = media::backup_location::resolve_root(&app_dir);
    let _ = std::fs::create_dir_all(&root);
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&root)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = &root; // no OS file-manager launch on non-Windows dev builds
    }
    Ok(())
}

// ── MOBILE-I1 — STOCK CHECKING from the desktop ─────────────────────────────────────────────────────────
//
// These commands are the desktop half of ONE contract. They call `sync::stock_check` — the same
// module `/api/stock-checks` calls — against the same `stock_checks` table in the server database.
// There is no desktop-specific table, no copy step and no reconciliation: a verdict entered on the
// phone and one entered here are rows in the same history, which is why each surface sees the
// other's checks without any sync code existing.
//
// Scope is NOT taken from the renderer. `tenant-1` / `branch-main` are the single-PC constants every
// other owner-gated command already uses; the caller may only say which product and what was seen.
// `checked_by` is verified against `users` before it is stored, so an unknown id is recorded as an
// unattributed check rather than as a name nobody can trace.

/// Record one stock check from the desktop. Returns the stored check — the new one, or the existing
/// one when `request_id` was already used (a double-click is not a second observation).
#[tauri::command]
async fn create_stock_check(
    state: tauri::State<'_, AppHandleState>,
    product_id: String,
    status: String,
    notes: Option<String>,
    user_id: Option<String>,
    request_id: Option<String>,
) -> Result<sync::stock_check::StockCheck, String> {
    let Some(parsed) = sync::stock_check::StockStatus::parse(status.trim()) else {
        return Err(sync::stock_check::StockCheckError::InvalidStatus.code().to_string());
    };
    let (conn, _id) = open_config_db(&state.server)?;

    // Attribution is verified, never trusted: an id that is not a real user becomes None.
    let verified_user: Option<String> = user_id.as_deref().filter(|u| !u.trim().is_empty()).and_then(|u| {
        conn.query_row(
            "SELECT id FROM users WHERE id = ?1 AND active = 1",
            rusqlite::params![u],
            |r| r.get::<_, String>(0),
        )
        .ok()
    });
    let display_name: Option<String> = verified_user.as_deref().and_then(|u| {
        conn.query_row("SELECT name FROM users WHERE id = ?1", rusqlite::params![u], |r| {
            r.get::<_, String>(0)
        })
        .ok()
    });

    let check = sync::stock_check::record(
        &conn,
        &state.data_root.business_db(),
        sync::stock_check::NewStockCheck {
            tenant_id: "tenant-1",
            branch_id: "branch-main",
            product_id: product_id.trim(),
            status: parsed,
            notes: notes.as_deref(),
            checked_by: verified_user.as_deref(),
            checked_by_name: display_name.as_deref(),
            source: sync::stock_check::StockCheckSource::Desktop,
            request_id: request_id.as_deref(),
        },
        uuid::Uuid::new_v4().to_string(),
        &chrono::Utc::now().to_rfc3339(),
    )
    .map_err(|e| e.code().to_string())?;
    Ok(check)
}

/// Full history for one product, newest first. The desktop detail view shows `[0]` as "last check";
/// `latest` is always derived from this list, never stored, so the two cannot disagree.
#[tauri::command]
async fn list_stock_checks(
    state: tauri::State<'_, AppHandleState>,
    product_id: String,
    limit: Option<u32>,
) -> Result<Vec<sync::stock_check::StockCheck>, String> {
    let (conn, _id) = open_config_db(&state.server)?;
    sync::stock_check::history(
        &conn,
        "tenant-1",
        "branch-main",
        product_id.trim(),
        limit.unwrap_or(20).clamp(1, 100),
    )
    .map_err(|e| e.code().to_string())
}

/// The newest check for each of the given products, as `{ product_id: check }`.
///
/// One call for a whole list, because the alternative — a command per row — is what turns a 200-item
/// overview into 200 database opens.
#[tauri::command]
async fn latest_stock_checks(
    state: tauri::State<'_, AppHandleState>,
    product_ids: Vec<String>,
) -> Result<std::collections::HashMap<String, sync::stock_check::StockCheck>, String> {
    let (conn, _id) = open_config_db(&state.server)?;
    let mut out = std::collections::HashMap::new();
    for id in product_ids.iter().take(1000) {
        if let Ok(Some(c)) = sync::stock_check::latest(&conn, "tenant-1", "branch-main", id.trim()) {
            out.insert(id.clone(), c);
        }
    }
    Ok(out)
}

// ── BACKUP-RETENTION — owner-configurable "keep last N complete snapshots" ──────────────────────────────
// Retention is OFF until the owner enables it; enabling does NOT prune existing snapshots — prune runs at
// boot AFTER the next fully-successful backup (media::backup::execute_pending_backup), never the newest and
// never an incomplete/foreign folder.

/// Read-only display of the current retention config (no owner gate: a keep-count is not a secret).
#[tauri::command]
fn get_backup_retention(
    app_handle: tauri::AppHandle,
) -> Result<media::backup_retention::RetentionInfo, String> {
    let app_dir = data_root_of(&app_handle)?;
    Ok(media::backup_retention::current(&app_dir))
}

/// OWNER-gated: enable/disable retention and set the keep count (clamped to [1, 1000]). Persists the config
/// only; the actual pruning happens after the next successful backup. Existing snapshots are never deleted
/// by this call.
#[tauri::command]
fn set_backup_retention(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
    enabled: bool,
    keep_count: i64,
) -> Result<media::backup_retention::RetentionInfo, String> {
    let owner_id = {
        let (conn, _id) = open_config_db(&state.server)?;
        let owner = sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
        owner.user_id().to_string()
    };
    let now = chrono::Utc::now().to_rfc3339();
    let (conn, _id) = open_config_db(&state.server)?; // writable; migrations ensure the v0017 table exists
    media::backup_retention::set_configured(&conn, enabled, keep_count, &owner_id, &now)
        .map_err(|code| code.code().to_string())?;
    drop(conn);
    let app_dir = data_root_of(&app_handle)?;
    Ok(media::backup_retention::current(&app_dir))
}

// ── MEDIA-ROOT-GC — owner-gated media-root cleanup (dry-run scan + quarantine apply) ────────────────────
// Both commands require the owner password. The scan is a pure dry-run (no FS/DB change). Apply refuses
// while a restore/backup is pending and requires a complete backup snapshot to already exist; it removes
// orphans via a quarantine (crash-safe) and never touches referenced media.

/// OWNER-gated dry-run: count/size of orphaned media-root files + referenced-but-missing findings. Mutates
/// nothing. Returns only relative paths + counts (no absolute local paths, no secrets).
#[tauri::command]
fn scan_unused_media(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<media::media_gc::GcReport, String> {
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let app_dir = data_root_of(&app_handle)?;
    media::media_gc::plan(&app_dir).map_err(|e| e.code().to_string())
}

/// OWNER-gated SCHEDULE: durably request a media-root GC. The move runs at the NEXT boot (write barrier —
/// no ingest/drain/writer active), so the caller must relaunch after this returns. Refuses while a
/// restore/backup is pending and requires a complete backup snapshot to already exist. Deletes NOTHING now.
#[tauri::command]
fn schedule_media_gc(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<(), String> {
    reject_if_move_pending(&app_handle)?;
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let app_dir = data_root_of(&app_handle)?;
    let run_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let (conn, _id) = open_config_db(&state.server)?; // v0018 media_gc_runs exists after migrations
    media::media_gc::schedule(&app_dir, &conn, &run_id, &now).map_err(|e| e.code().to_string())
}

/// Clear a pending GC intent — the coordinated-relaunch rollback path calls this if scheduling fails after
/// the intent was written, so a cancelled schedule never triggers a boot move. Not owner-gated (it only
/// REMOVES a scheduled destructive action; it can never delete media).
#[tauri::command]
fn clear_pending_gc_intent(app_handle: tauri::AppHandle) -> Result<(), String> {
    let app_dir = data_root_of(&app_handle)?;
    media::media_gc::clear_intent(&app_dir);
    Ok(())
}

/// OWNER-gated FINALIZE: the ONLY permanent deletion. Re-checks the reference set, moves back anything now
/// referenced, then purges the retained quarantine. Nothing referenced is ever deleted.
#[tauri::command]
fn finalize_media_gc(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppHandleState>,
    email: String,
    password: String,
) -> Result<media::media_gc::GcApplyReport, String> {
    reject_if_move_pending(&app_handle)?;
    {
        let (conn, _id) = open_config_db(&state.server)?;
        sync::primary::authorize_owner(&conn, "tenant-1", "branch-main", &email, &password)
            .map_err(|code| code.to_string())?;
    }
    let app_dir = data_root_of(&app_handle)?;
    let now = chrono::Utc::now().to_rfc3339();
    let (conn, _id) = open_config_db(&state.server)?;
    media::media_gc::finalize(&app_dir, &conn, &now).map_err(|e| e.code().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let ctx = tauri::generate_context!();
    // MULTI-BRANCH READ-ONLY Stufe 0: nur mit genau `--filialansicht` ein getrennter Nur-Lesen-Prozess.
    // Ohne das Argument läuft alles Folgende unverändert.
    if filialansicht::requested() {
        filialansicht::run(ctx);
        return;
    }
    tauri::Builder::default()
        // MULTI-BRANCH Stufe 2 — Filialabzug-Dienst (Hinweis nach Speichern, nachlaufender 3-Minuten-Takt).
        .manage(filialabzug_dienst::Dienst::neu())
        // POST-RELEASE-SHUTDOWN — single-instance guard MUST be the first plugin. A second manually
        // launched instance runs this callback in the EXISTING instance (focus + surface the main
        // window) and then exits ITSELF before it can initialise any DB, autosave, mobile drain,
        // backup or LAN server — the only defence against two concurrent writers to the same
        // lataif.db / lataif_sync_server.db. argv/cwd are NEVER logged (may carry paths/secrets).
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            // INSTANCE-LOCK — noch VOR dem Datenort: eine zweite Kopie darf nicht einmal entscheiden, wo die
            // Daten liegen, geschweige denn eine Datenbank, einen Server oder einen Drain starten. Das Plugin
            // oben lässt eine zweite Kopie weiterlaufen, wenn es das Fenster der ersten nicht findet (siehe
            // instance_lock.rs) — diese Sperre nicht. Beim Neustart läuft die alte Kopie noch kurz aus: warten.
            // Fail-closed: lässt sich die Sperre technisch nicht einrichten, startet NICHTS — ohne Sperre
            // wüsste niemand, ob gerade eine zweite Kopie dieselben Daten schreibt.
            let lock = app
                .path()
                .app_local_data_dir()
                .map_err(|e| instance_lock::LockError::Io(format!("local app data folder unavailable: {e}")))
                .and_then(|lock_dir| {
                    instance_lock::acquire_waiting(&lock_dir, instance_lock::RELAUNCH_WAIT, instance_lock::RETRY_STEP)
                });
            match lock {
                // Für die ganze Lebensdauer des Prozesses: Tauri hält registrierten Zustand bis zum Ende.
                Ok(lock) => {
                    app.manage(InstanceLockState(lock));
                }
                Err(instance_lock::LockError::HeldByAnotherProcess) => {
                    eprintln!("[instance-lock] another LATAIF process holds the lock — this copy exits without opening anything");
                    show_fatal_box("LATAIF — already running", ALREADY_RUNNING_MESSAGE);
                    app.handle().cleanup_before_exit();
                    std::process::exit(0);
                }
                Err(instance_lock::LockError::Io(e)) => {
                    eprintln!("[instance-lock] safety lock could not be set up ({e}) — not starting");
                    show_fatal_box("LATAIF — start-up safety lock", &lock_setup_failed_message(&e));
                    app.handle().cleanup_before_exit();
                    std::process::exit(1);
                }
            }
            // DATA-ROOT-I1 — the FIRST thing that happens in the process, before recovery, before any
            // database or media file is opened, and before the window exists. `app_data_dir()` is used
            // here for one purpose only: to find the LOCATOR. It is no longer, by itself, an answer to
            // "where is the data".
            //
            // Failure is fatal on purpose. Every alternative — falling back to AppData, creating the
            // folder, starting with an empty database — ends with someone working in the wrong data set
            // and not noticing. A disconnected drive must look like "come back later", never like "start
            // over", so the app tells the owner what is wrong and stops.
            let locator_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("app data dir unavailable: {e}"))?;
            // DATA-ROOT-I1 / B2 — a pending MOVE is reconciled here, before the root is handed out:
            // "where is the data" and "is a move half-done" cannot be answered independently, because
            // after the locator write the honest answer to the first is the target and only the intent
            // knows whether that target was ever proven.
            // DATA-ROOT-B1a — drei Zustaende, nicht zwei. Bevor irgendetwas geoeffnet wird, wird
            // der eine Fall abgetrennt, den niemand ausser einem Menschen beantworten darf: ein
            // vollstaendig leeres Kontrollverzeichnis. Es kann ein echter Erststart sein oder ein
            // neu aufgesetzter Rechner, dessen Daten auf einem anderen Laufwerk liegen — und ein
            // Bootstrap waere fuer den zweiten Fall die eine Antwort, die niemand zuruecknehmen
            // kann. Ein Verzeichnis MIT Daten ist keine Frage (Altbestand), ein registrierter oder
            // widerspruechlicher Zustand auch nicht (der faellt weiter unten fail-closed).
            //
            // In diesem Zustand startet NICHTS: keine Business-DB, kein LAN-Server, kein Mobile-
            // Server, keine Backup-/Restore-/GC-Wege, kein Drain, kein Timer. Nur das Fenster und
            // die zwei Kommandos, die die Weiche braucht.
            // TEST-ISOLATION — der Zeiger selbst wird geprüft, BEVOR die Auflösung irgendetwas am Ziel anfasst
            // (sie darf dort eine halbfertige Markierung abschließen). Nur im Automations-Build.
            #[cfg(feature = "e2e")]
            if let Ok(Some(loc)) = data_root::read_locator(&locator_dir) {
                if let Err(msg) = e2e_assert_isolated_data_root(std::path::Path::new(loc.data_root.trim()), &locator_dir) {
                    eprintln!("[data-root] {msg}");
                    show_fatal_data_root_error(&msg);
                    return Err(msg.into());
                }
            }
            if matches!(
                data_root::resolve_or_first_run(&locator_dir),
                Ok(data_root::Resolution::FirstRunUndecided)
            ) {
                eprintln!("[data-root] first run undecided — nothing was created; asking the user");
                app.manage(FirstRunState { control_dir: locator_dir.clone(), busy: AtomicBool::new(false) });
                return Ok(());
            }
            // CENTRAL-C1 — die eine Kommandobruecke des Prozesses. Sie steht ERST hier: ein Start,
            // der noch nach seinem Datenort fragt, hat keine Geschaeftsmaschine, die etwas
            // ausfuehren koennte. Bereit ist sie damit noch nicht — das meldet der Renderer selbst.
            bridge::install(bridge::Bridge::new(Box::new(WindowSink { app: app.handle().clone() })));

            // P1 — Restlücke Umzug: ein geplanter Umzug läuft gleich (vor der Wartungsprüfung im aufgelösten
            // Ordner). Quelle als „App aktiv" belegen und in Quelle + Ziel die Wartungssperre prüfen; die
            // Belegung hält bis nach dem Umzug (`move_guard` wird vor der normalen Datenordner-Sperre freigegeben).
            let move_guard = match data_root_move::read_intent(&locator_dir) {
                None => None,
                Some(intent) => match maintenance_lock::guard_pending_move(
                    std::path::Path::new(&intent.source_root),
                    std::path::Path::new(&intent.target_root),
                    instance_lock::RELAUNCH_WAIT,
                    instance_lock::RETRY_STEP,
                ) {
                    Ok(g) => g,
                    Err(maintenance_lock::MoveGuardBlock::Maintenance(d)) => {
                        eprintln!("[maintenance-lock] pending data move blocked by maintenance lock ({d}) — not starting");
                        show_fatal_box("LATAIF — data maintenance", maintenance_lock::BLOCKING_MESSAGE);
                        app.handle().cleanup_before_exit();
                        std::process::exit(1);
                    }
                    Err(maintenance_lock::MoveGuardBlock::Held) => {
                        eprintln!("[data-root-lock] pending data move: source held by another process — not starting");
                        show_fatal_box("LATAIF — data folder in use", maintenance_lock::ACTIVE_HELD_MESSAGE);
                        app.handle().cleanup_before_exit();
                        std::process::exit(1);
                    }
                    Err(maintenance_lock::MoveGuardBlock::Io(e)) => {
                        eprintln!("[data-root-lock] pending data move: lock could not be set up ({e}) — not starting");
                        show_fatal_box("LATAIF — start-up safety lock", &lock_setup_failed_message(&e));
                        app.handle().cleanup_before_exit();
                        std::process::exit(1);
                    }
                },
            };
            let root = match data_root_move::resolve_with_pending_move(&locator_dir) {
                Ok((r, outcome)) => {
                    if outcome != data_root_move::MoveOutcome::None {
                        eprintln!("[data-move] boot outcome: {outcome:?}");
                    }
                    r
                }
                Err(e) => {
                    let msg = e.message(None);
                    eprintln!("[data-root] {} — {}", e.code(), msg);
                    show_fatal_data_root_error(&msg);
                    return Err(format!("{}: {}", e.code(), msg).into());
                }
            };
            eprintln!(
                "[data-root] active root: {} (legacyInPlace={})",
                root.path().display(),
                root.is_legacy_in_place()
            );
            // TEST-ISOLATION — im Automations-Build vor JEDEM weiteren Schritt (Aufräumen, Recovery, DB, Medien).
            #[cfg(feature = "e2e")]
            if let Err(msg) = e2e_assert_isolated_data_root(root.path(), &locator_dir) {
                eprintln!("[data-root] {msg}");
                show_fatal_data_root_error(&msg);
                return Err(msg.into());
            }
            // P1-WARTUNG — ZUERST den Datenordner als „App aktiv" exklusiv belegen (bis Prozessende, Absturz gibt ihn
            // frei), DANN die Wartungssperre prüfen. Ein Wartungswerkzeug legt seine Sperre an und prüft danach diese
            // Datei — so sieht bei jedem gleichzeitigen Start mindestens eine Seite die andere (maintenance_lock.rs).
            drop(move_guard); // eigene Umzugs-Belegung der Quelle zuerst lösen (sonst sperrt sie die Quelle gegen uns selbst)
            match maintenance_lock::hold_active(root.path(), instance_lock::RELAUNCH_WAIT, instance_lock::RETRY_STEP) {
                Ok(l) => {
                    app.manage(DataRootLockState(l));
                }
                Err(instance_lock::LockError::HeldByAnotherProcess) => {
                    eprintln!("[data-root-lock] data folder held by another process — not starting");
                    show_fatal_box("LATAIF — data folder in use", maintenance_lock::ACTIVE_HELD_MESSAGE);
                    app.handle().cleanup_before_exit();
                    std::process::exit(1);
                }
                Err(instance_lock::LockError::Io(e)) => {
                    eprintln!("[data-root-lock] data folder lock could not be set up ({e}) — not starting");
                    show_fatal_box("LATAIF — start-up safety lock", &lock_setup_failed_message(&e));
                    app.handle().cleanup_before_exit();
                    std::process::exit(1);
                }
            }
            // A2-WARTUNG — eine laufende oder abgebrochene OFFLINE-Wartung (Sperrdatei im Datenordner, siehe
            // maintenance_lock.rs) hält den ganzen Start an: kein Aufräumen, keine Recovery, kein Restore/Backup,
            // keine Datenbank, kein Sync-/Mobile-Server (also auch kein Schreiben von PC2 oder Handy). Fail-closed.
            if let maintenance_lock::MaintenanceState::Locked(detail) = maintenance_lock::state(root.path()) {
                eprintln!("[maintenance-lock] offline maintenance lock present ({detail}) — not starting");
                show_fatal_box("LATAIF — data maintenance", maintenance_lock::BLOCKING_MESSAGE);
                app.handle().cleanup_before_exit();
                std::process::exit(1);
            }
            let app_dir = root.path().to_path_buf();
            // v0.8.44 — dead copies of the locator / move intent that an earlier move carried into the
            // data root. Narrowly gated (never on a legacy in-place root, never during a move) — see
            // `cleanup_stale_control_copies`.
            let dropped = data_root_move::cleanup_stale_control_copies(&locator_dir, &root);
            if !dropped.is_empty() {
                eprintln!("[data-root] removed stale control-plane copies: {}", dropped.join(", "));
            }
            // B1 orphan finding: our own atomic-write leftovers, and ONLY those. Skipped entirely while
            // a move is pending, so a recoverable move's files can never be swept away.
            let swept = data_root_move::cleanup_own_temp_files(&locator_dir);
            if swept > 0 {
                eprintln!("[data-root] removed {swept} orphaned temp file(s)");
            }
            // MEDIA-04B2A12-R3 — boot recovery for an interrupted atomic restore. MUST run before ANY DB
            // or media file is opened. A pre-commit journal rolls the tree back to the exact prior state;
            // the committed state is kept; an unrecoverable journal fails startup closed (no DB/media use).
            if let Err(e) = media::restore_recovery::recover(&app_dir) {
                return Err(format!("restore boot recovery failed: {}", e.code()).into());
            }
            // MEDIA-04B2A12-U1-R1 — apply a SCHEDULED restore now, still before any DB/media open and after
            // the journal has been reconciled. Re-validates the snapshot, swaps DB+media as a unit (DBs
            // closed), and clears the intent only on durable success (exactly-once). Fail-closed: any error
            // aborts startup so the app never opens partially-restored DBs.
            match media::restore::execute_pending_restore(&app_dir) {
                Ok(Some(_)) => { /* a pending restore was applied + the intent consumed */ }
                Ok(None) => { /* nothing scheduled */ }
                Err(e) => return Err(format!("scheduled restore failed: {}", e.code()).into()),
            }
            // MOBILE-04B2A12-U2-R1 — apply a SCHEDULED backup now, still before any DB/media open (all DBs
            // closed → maximally consistent). Publishes the `complete` snapshot atomically and clears the
            // intent exactly once. Fail-closed: any error aborts startup.
            // BACKUP-LOCATION — a scheduled backup is best-effort at boot: it writes a NEW snapshot dir and
            // never mutates the live DBs/media, so a failure must NOT brick startup (e.g. an owner-chosen
            // external drive that is disconnected right now). The intent is KEPT on failure (never cleared
            // except on durable success), so the backup retries on a later boot once the target is reachable;
            // the error is surfaced in the logs. A RESTORE, by contrast, stays fail-closed above.
            match media::backup::execute_pending_backup(&app_dir) {
                Ok(Some(_)) => { /* a pending backup was published + the intent consumed */ }
                Ok(None) => { /* nothing scheduled */ }
                Err(e) => eprintln!("scheduled backup deferred (kept intent): {}", e.code()),
            }
            // MOBILE-04B2A14-I3/BLOB-I3 — safe staging GC. Runs AFTER recovery/restore/backup (so their
            // intents/journals are consumed) and BEFORE any DB/server start (the server DB is quiescent +
            // read-only here). Order inside: temp targets (stale `backup-ws-*` / orphan `.ingest-journal/
            // *.tmp`) then terminal mobile-staging blobs (server-DB liveness: only conflict/quarantined or
            // no-row, past grace). It removes ONLY proven orphans; recovery ALWAYS precedes it. Best-effort,
            // NOT a safety gate: an error is logged and boot continues (allowlist + TOCTOU re-check mean no
            // protected file can have been touched), so a cleanup failure never blocks startup.
            match media::staging_gc::execute_boot_gc(&app_dir) {
                Ok(r) => eprintln!("staging gc: deleted={} skipped={}", r.deleted, r.skipped),
                Err(e) => eprintln!("staging gc skipped: {}", e.code()),
            }
            // MEDIA-ROOT-GC — the write barrier is HERE: this runs before the LAN server starts and before
            // the frontend loads, so no ingest / mobile-drain / media writer is active. First apply a
            // SCHEDULED gc (move orphans into the retained quarantine — never purge); then RECONCILE any
            // retained quarantine (move back anything that became referenced again, retain the rest). The
            // permanent purge only ever happens via an explicit owner finalize, never at boot. Best-effort:
            // fail-closed (no move / retain-all on any error) and boot continues.
            match media::media_gc::execute_pending_gc(&app_dir) {
                Ok(Some(r)) => eprintln!("media gc: quarantined={} skipped={} failed={}", r.quarantined, r.skipped, r.failed),
                Ok(None) => {}
                Err(e) => eprintln!("media gc deferred (no move): {}", e.code()),
            }
            match media::media_gc::reconcile_quarantine(&app_dir) {
                Ok(r) => { if r.moved_back > 0 || r.retained > 0 { eprintln!("media gc reconcile: movedBack={} retained={} failed={}", r.moved_back, r.retained, r.failed); } }
                Err(e) => eprintln!("media gc reconcile skipped: {}", e.code()),
            }
            // DATA-ROOT-I1 — every runtime path below comes from the resolved root, not from a
            // literal joined onto whatever directory happened to be at hand.
            let server = Arc::new(sync::SyncServer::new(root.clone(), resolve_sync_port()));
            // MEDIA-04A-2A-R2 — build the ingest service exactly once, at app
            // setup, and share it via Tauri-managed state. Building one per
            // command handler (the previous shape) gave each handler its own
            // identity_locks map, silently breaking the concurrency contract.
            let media_ingest =
                Arc::new(media::ingest::MediaIngestService::new(root.media_root()));
            let mobile_staging_root = root.mobile_staging_root();
            let _ = std::fs::create_dir_all(&mobile_staging_root);
            // CENTRAL-C3C — die neutrale Zwischenablage anlegen und beim Start aufraeumen: was
            // niemand abgeholt hat, ist nach einem Tag kein Vorhaben mehr, sondern Muell. Der
            // Kehrbesen laeuft NUR hier, nie im Betrieb: eine Ablage, die waehrend eines laufenden
            // Auftrags verschwaende, waere ein Fehler, den niemand erklaeren kann.
            let command_staging_root = root.command_staging_root();
            let _ = std::fs::create_dir_all(&command_staging_root);
            let swept = sync::media_staging::sweep_expired(
                &command_staging_root,
                std::time::SystemTime::now(),
                sync::media_staging::STAGED_TTL,
            );
            if swept > 0 {
                println!("[staging] removed {swept} expired command-staging blobs");
            }
            app.manage(AppHandleState { server, media_ingest, mobile_staging_root, data_root: root });
            // MULTI-BRANCH Stufe 2 — nur hier (Primary mit eigenem Bestand) läuft der Abzugsfaden.
            filialabzug_dienst::faden_starten(app.handle().clone(), app.state::<std::sync::Arc<filialabzug_dienst::Dienst>>().inner().clone());

            // M5-B — native WebView2-Reload-Bruecke (nur Windows) auf dem Main-Webview
            // installieren: F5/Ctrl+R nativ unterdruecken und als Tauri-Event ans Frontend
            // melden, das den durablen M5-Save-vor-Reload-Flow faehrt.
            #[cfg(windows)]
            {
                if let Some(window) = app.get_webview_window("main") {
                    reload_bridge::install(&window, app.handle().clone());
                } else {
                    eprintln!("[m5-reload-bridge] main webview window not found — bridge not installed");
                }
            }

            // MEDIA-EDIT-PRESERVE-I2E — automation marker, compiled out of every production build.
            // ONLY the `e2e` binary stamps this flag, and the ONLY thing the frontend does with it is
            // honour an automation-set `window.__e2eHoldGallerySeed`, which DELAYS the existing gallery
            // seed so the pre-seed UI contract can be observed deterministically. No product data, no
            // gallery content and no persisted state is involved, and a release build never sets the
            // flag — so that branch can never engage for a real user.
            #[cfg(feature = "e2e")]
            {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.eval("window.__LATAIF_E2E__ = true;");
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // MULTI-BRANCH Stufen 2 und 5 — Filialabzug (Filiale) und externe Filialen (Owner).
            filialabzug_dienst::filialabzug_status,
            filialabzug_dienst::filialabzug_einrichten,
            filialabzug_dienst::filialabzug_passwort,
            filialabzug_dienst::filialabzug_aktiv,
            filialabzug_dienst::filialabzug_hinweis,
            filialabzug_dienst::filialabzug_jetzt,
            filialabzug_dienst::filialen_extern_liste,
            filialabzug_dienst::filialen_extern_hinzufuegen,
            filialabzug_dienst::filialen_extern_entfernen,
            filialabzug_dienst::filialen_extern_umbenennen,
            filialabzug_dienst::filialansicht_oeffnen,
            filialabzug_dienst::filialansichten_schliessen,
            // DATA-ROOT-I1 — the renderer's only way to learn where anything lives.
            get_runtime_paths,
            // R7C — der Ordner der offenen PC2-Speichervorgänge (auch ohne Geschäftsbestand).
            get_pending_saves_root,
            // AI-OPT 1d — lokales KI-Zählwerk.
            ai_usage_record,
            ai_usage_get,
            // DATA-ROOT-I1 / B2 — move the data root (preflight → schedule → boot-time move).
            preflight_data_root_move,
            schedule_data_root_move,
            clear_pending_data_root_move,
            // CENTRAL-C1 — die Renderer-Seite der Kommandobruecke.
            bridge_announce_ready,
            bridge_reply,
            pending_data_root_move,
            sync_server_start,
            primary_status,
            primary_configure,
            primary_adopt_legacy,
            primary_migrate_legacy,
            // M6-B2A4 — local-only owner provisioning. No HTTP equivalent exists.
            server_owner_status,
            server_owner_provision,
            server_owner_change_password,
            // M6-B2B/B2C — trust root + authority. INACTIVE: no route consults them.
            trust_root_status,
            trust_root_initialize,
            trust_root_export_recovery,
            trust_root_import_recovery,
            authority_status,
            authority_initialize,
            authority_transfer_issue,
            authority_transfer_import,
            authority_transfer_receipt,
            authority_transfer_confirm,
            authority_transfer_commit,
            authority_transfer_commit_token,
            authority_transfer_activate,
            authority_transfer_abort,
            authority_transfer_abort_import,
            authority_prepare_recovery,
            authority_revoke,
            device_status,
            device_create_enrollment_request,
            device_approve_enrollment,
            device_import_enrollment_response,
            device_revoke,
            device_begin_reenrollment,
            inventory_add_item,
            inventory_link_device,
            inventory_resolve_item,
            inventory_list,
            inventory_attest,
            cutover_readiness,
            cutover_mark_ready,
            cutover_attempt_activation,
            sync_server_stop,
            sync_server_status,
            discover_lan_servers,
            print_raw_zpl,
            // MEDIA-04A-2A — guarded media command bridge (registered; no UI caller yet).
            media_prepare_stock_image,
            storage_free_bytes,
            verify_owner_credentials,
            // DATA-ROOT-B1a — die zwei Kommandos der Erstlauf-Weiche. Sie sind die EINZIGEN, die in
            // einem Prozess ohne Datenwurzel etwas tun koennen; alle anderen verlangen den
            // AppHandleState, den es dort nicht gibt.
            first_run_pending,
            first_run_setup_new,
            first_run_validate_candidate,
            first_run_adopt,
            // MOBILE-I1 — the desktop half of the shared stock-check contract. Same module and
            // same table as /api/stock-checks, so neither surface needs to know the other exists.
            create_stock_check,
            list_stock_checks,
            latest_stock_checks,
            media_commit_stock_image,
            media_abort_stock_image,
            media_read_verified,
            media_read_verified_raw,
            media_publish_original,
            media_stat_original,
            media_recover_ingests,
            media_ingest_journal_present,
            maintenance_mode_set,
            maintenance_mode_status,
            maintenance_log_append,
            media_recompress_stored,
            // MOBILE-04B2A6-I1 — the internal mobile-upload claim/handoff commands are now REGISTERED,
            // but activation is scope-gated: every wrapper's first act (after opening the config DB and
            // building the caller's expected scope) is the evidence-driven `mobile_runtime_gate`, and
            // the authoritative revision fence still runs INSIDE each mutation's BEGIN IMMEDIATE tx. In
            // production the binding is unconfigured until an owner configures it, so all six fail closed
            // and nothing is claimed, prepared, or mutated; the JS worker still starts only on an
            // explicit trigger. Registration alone does not process anything.
            mobile_upload_claim,
            mobile_upload_prepare_image,
            mobile_upload_renew,
            mobile_upload_release,
            mobile_upload_defer,
            mobile_upload_mark_quarantined,
            mobile_upload_mark_ready,
            //
            // MOBILE-04B2A3 — the runtime-scope EVIDENCE read (read-only, no secret).
            // CENTRAL-C3C — die neutrale Zwischenablage: Bytes lesen und verwerfen. Kein Pfad,
            // keine Geschaeftstabelle; die Kennung ist der Hash des Inhalts.
            staging_media_read,
            staging_media_discard,
            // POST-PARITY R7B PP-12 — Belegbilder: am Primary und beim Abholen aus der Ablage.
            media_normalize_record_image,
            staging_media_read_record,
            mobile_runtime_scope_evidence,
            // MOBILE-04B2A5 — the secure owner runtime-scope provisioning path: a non-secret OPTIONS
            // read + the owner-gated CONFIGURE (bcrypt via authorize_owner). These configure the
            // binding ONLY; the 6 mobile MUTATION commands stay unregistered and the worker blocked.
            mobile_runtime_scope_options,
            mobile_runtime_scope_configure,
            list_restore_snapshots,
            schedule_restore_snapshot,
            preview_restore_snapshot,
            schedule_backup_snapshot,
            get_backup_location,
            set_backup_location,
            reset_backup_location,
            open_backup_location,
            get_backup_retention,
            set_backup_retention,
            scan_unused_media,
            schedule_media_gc,
            clear_pending_gc_intent,
            finalize_media_gc,
            stop_server_and_confirm_free,
            clear_pending_backup_intent,
            clear_pending_restore_intent,
            staging_gc_dry_run,
            finalize_application_shutdown
        ])
        .run(ctx)
        .expect("error while running tauri application");
}
