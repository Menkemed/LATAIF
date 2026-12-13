//! MULTI-BRANCH READ-ONLY — Stufe 0 (Plan V4, `docs/ai/plan-filial-ansicht.md`).
//!
//! Zweiter Startmodus derselben `lataif.exe`: `lataif.exe --filialansicht`. Ein Programm, ein Installer, ein
//! Update-Kanal — aber ein vollständig getrennter Prozess:
//!
//! * eigene App-Kennung `<Kennung>.filialansicht` (vor dem Start gesetzt) → eigenes AppData, LocalAppData;
//! * ausdrücklich eigenes WebView-Profil (`data_directory`) → eigener localStorage, IndexedDB, Caches;
//! * eigene Instanzsperre in seinem LocalAppData; das Single-Instance-Plugin des Hauptprogramms wird nicht geladen;
//! * kein Datenort-Zeiger (`data_root` wird hier nie benutzt), kein Sync-/Mobile-Server, keine Bridge, keine Wartung,
//!   kein Updater, keine Dateisystem-Rechte im Frontend; genau ein Lesebefehl (`filialansicht_status`);
//! * eigener Frontend-Einstieg `filialansicht.html`, der nichts aus der Hauptanwendung importiert.
//!
//! Ohne das Argument läuft `run()` in `lib.rs` exakt wie vorher.
use std::path::{Path, PathBuf};
use tauri::{Manager, WebviewUrl};

use crate::instance_lock;

/// Startargument des Nur-Lesen-Modus.
pub const ARG: &str = "--filialansicht";
/// Anhang an die App-Kennung des Hauptprogramms.
pub const IDENT_SUFFIX: &str = ".filialansicht";
/// Fensterkennung (nicht `main`: nichts aus dem Hauptprogramm adressiert dieses Fenster).
pub const WINDOW_LABEL: &str = "filialansicht";
/// Unterordner des eigenen LocalAppData für das WebView-Profil.
pub const WEBVIEW_DIR: &str = "filialansicht-webview";
/// Eigener HTML-Einstieg (Vite-Mehrseiten-Build).
pub const ENTRY: &str = "filialansicht.html";

/// Wurde der Nur-Lesen-Modus verlangt? Nur exakt `--filialansicht` (kein Präfix, kein `=`).
pub fn requested_in<I: IntoIterator<Item = String>>(args: I) -> bool {
    args.into_iter().skip(1).any(|a| a == ARG)
}

pub fn requested() -> bool {
    requested_in(std::env::args())
}

/// Kennung des Nur-Lesen-Prozesses: immer verschieden von der des Hauptprogramms.
pub fn viewer_identifier(base: &str) -> String {
    format!("{base}{IDENT_SUFFIX}")
}

/// Sicherheitsnetz: Ein Pfad des Nur-Lesen-Prozesses muss im Ordner der eigenen Kennung liegen.
fn assert_own_dir(dir: &Path, identifier: &str) -> Result<(), String> {
    let ok = dir.file_name().and_then(|n| n.to_str()) == Some(identifier) && identifier.ends_with(IDENT_SUFFIX);
    if ok { Ok(()) } else { Err(format!("FILIALANSICHT_PFAD_NICHT_GETRENNT: {}", dir.display())) }
}

/// E2E: der Nur-Lesen-Prozess braucht einen eigenen DevTools-Port (das Hauptprogramm nutzt 9223).
#[cfg(feature = "e2e")]
fn e2e_browser_args(args: Option<String>) -> Option<String> {
    let port = std::env::var("LATAIF_E2E_FILIALANSICHT_CDP").unwrap_or_else(|_| "9233".to_string());
    args.map(|a| a.replace("--remote-debugging-port=9223", &format!("--remote-debugging-port={port}")))
}

struct ViewerState {
    webview_data_dir: PathBuf,
    _lock: instance_lock::InstanceLock,
    lock_path: PathBuf,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    mode: &'static str,
    identifier: String,
    pid: u32,
    app_data_dir: String,
    app_local_data_dir: String,
    webview_data_dir: String,
    instance_lock: String,
}

#[tauri::command]
fn filialansicht_status(app: tauri::AppHandle, state: tauri::State<'_, ViewerState>) -> Result<Status, String> {
    let p = app.path();
    Ok(Status {
        mode: "filialansicht",
        identifier: app.config().identifier.clone(),
        pid: std::process::id(),
        app_data_dir: p.app_data_dir().map_err(|e| e.to_string())?.display().to_string(),
        app_local_data_dir: p.app_local_data_dir().map_err(|e| e.to_string())?.display().to_string(),
        webview_data_dir: state.webview_data_dir.display().to_string(),
        instance_lock: state.lock_path.display().to_string(),
    })
}

/// Startet den Nur-Lesen-Prozess. Kehrt erst zurück, wenn er endet.
pub fn run(mut ctx: tauri::Context<tauri::Wry>) {
    let identifier = viewer_identifier(&ctx.config().identifier);
    ctx.config_mut().identifier = identifier.clone();
    // Das Fenster des Hauptprogramms wird NICHT automatisch erzeugt; wir bauen ein eigenes aus seiner Vorlage.
    let mut win = ctx.config().app.windows.first().cloned().unwrap_or_default();
    ctx.config_mut().app.windows.clear();
    win.label = WINDOW_LABEL.to_string();
    win.title = "LATAIF — Filialansicht (nur lesen)".to_string();
    win.url = WebviewUrl::App(ENTRY.into());
    win.create = false;
    #[cfg(feature = "e2e")]
    {
        win.additional_browser_args = e2e_browser_args(win.additional_browser_args.take());
    }

    let result = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![filialansicht_status])
        .setup(move |app| {
            let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
            let local = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
            assert_own_dir(&data, &identifier)?;
            assert_own_dir(&local, &identifier)?;
            std::fs::create_dir_all(&local).map_err(|e| e.to_string())?;
            let lock = match instance_lock::try_acquire(&local) {
                Ok(l) => l,
                Err(instance_lock::LockError::HeldByAnotherProcess) => {
                    eprintln!("[filialansicht] läuft bereits — dieser Start endet ohne etwas zu öffnen");
                    app.handle().cleanup_before_exit();
                    std::process::exit(0);
                }
                Err(instance_lock::LockError::Io(e)) => return Err(format!("Instanzsperre: {e}").into()),
            };
            let webview_data_dir = local.join(WEBVIEW_DIR);
            tauri::WebviewWindowBuilder::from_config(app.handle(), &win)?
                .data_directory(webview_data_dir.clone())
                .initialization_script("window.__LATAIF_FILIALANSICHT__ = true;")
                .build()?;
            let lock_path = instance_lock::lock_path(&local);
            app.manage(ViewerState { webview_data_dir, _lock: lock, lock_path });
            Ok(())
        })
        .run(ctx);
    if let Err(e) = result {
        eprintln!("[filialansicht] Start fehlgeschlagen: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nur_das_genaue_argument_schaltet_um() {
        let a = |v: &[&str]| requested_in(v.iter().map(|s| s.to_string()));
        assert!(!a(&["lataif.exe"]));
        assert!(a(&["lataif.exe", "--filialansicht"]));
        assert!(!a(&["--filialansicht"])); // argv[0] zählt nicht
        assert!(!a(&["lataif.exe", "--filialansicht=1"]));
        assert!(!a(&["lataif.exe", "--filialansichtx"]));
    }

    #[test]
    fn kennung_ist_immer_eine_andere() {
        assert_eq!(viewer_identifier("com.lataif.app"), "com.lataif.app.filialansicht");
        assert_ne!(viewer_identifier("com.lataif.app"), "com.lataif.app");
        assert_eq!(viewer_identifier("com.lataif.app.e2e"), "com.lataif.app.e2e.filialansicht");
    }

    #[test]
    fn fremde_ordner_werden_abgelehnt() {
        let id = "com.lataif.app.filialansicht";
        assert!(assert_own_dir(Path::new(r"C:\Users\x\AppData\Roaming\com.lataif.app.filialansicht"), id).is_ok());
        assert!(assert_own_dir(Path::new(r"C:\Users\x\AppData\Roaming\com.lataif.app"), id).is_err());
        assert!(assert_own_dir(Path::new(r"E:\LATAIF\Data"), id).is_err());
        assert!(assert_own_dir(Path::new(r"C:\x\com.lataif.app"), "com.lataif.app").is_err());
    }
}
