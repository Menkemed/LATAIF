//! MULTI-BRANCH READ-ONLY — Stufen 0 und 3 (Plan V4, `docs/ai/plan-filial-ansicht.md`).
//!
//! Zweiter Startmodus derselben `lataif.exe`. Ein Programm, ein Installer, ein Update-Kanal — aber ein vollständig
//! getrennter Prozess:
//!
//! * `lataif.exe --filialansicht <filialId> <filialOrdner> <name>` (Stufe 3): eigene Kennung
//!   `<Kennung>.filialansicht.<filialId>` je Filiale → eigenes AppData/LocalAppData, ausdrücklich eigenes
//!   WebView-Profil, eigene Instanzsperre. Lädt die vollständige Oberfläche (`index.html`) im Nur-Lesen-Modus.
//! * `lataif.exe --filialansicht` ohne Filiale (Stufe 0): Diagnoseseite `filialansicht.html`.
//! * Nie: Datenort-Zeiger, eigene Datenbank, Sync-/Mobile-Server, Bridge, Wartung, Sicherung, Updater, Plugins.
//!   Es gibt **keinen** Schreibbefehl: Die Datenbank kommt als Bytes in den Speicher und geht nie zurück.
//! * Befehle: Status, entsperren (Filial-Passwort → Datenschlüssel per DPAPI im eigenen LocalAppData), neuesten
//!   gültigen Abzug laden (Drive oder verschlüsselte Offline-Kopie; nie ein älterer statt eines neueren), DB-Bytes,
//!   Fotos entschlüsseln — unter denselben Befehlsnamen wie im Hauptprogramm (`media_read_verified[_raw]`), damit
//!   die Oberfläche unverändert bleibt.
//!
//! Ohne das Argument läuft `run()` in `lib.rs` exakt wie vorher.
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{Manager, WebviewUrl};

use crate::filialabzug as fa;
use crate::instance_lock;

/// Startargument des Nur-Lesen-Modus.
pub const ARG: &str = "--filialansicht";
/// Anhang an die App-Kennung des Hauptprogramms.
pub const IDENT_SUFFIX: &str = ".filialansicht";
/// Fensterkennung (nicht `main`: nichts aus dem Hauptprogramm adressiert dieses Fenster).
pub const WINDOW_LABEL: &str = "filialansicht";
/// Unterordner des eigenen LocalAppData für das WebView-Profil.
pub const WEBVIEW_DIR: &str = "filialansicht-webview";
/// Diagnose-Einstieg (Stufe 0).
pub const ENTRY: &str = "filialansicht.html";
/// Signaldateien vom Hauptprogramm: nach vorn holen / beenden (vor einem Update).
pub const SIGNAL_VORN: &str = "signal-vorn";
pub const SIGNAL_ENDE: &str = "signal-ende";
const OFFLINE_DIR: &str = "offline";
const FOTO_CACHE_DIR: &str = "fotos-cache";
const SCHLUESSEL_LOKAL: &str = "filialschluessel.dpapi";
const HOECHSTE_SEQ: &str = "hoechste-seq";
/// Direktstart mit `--filialansicht` für eine Filiale, die das Hauptprogramm dieser Installation nicht eingetragen hat.
pub const E_NICHT_BERECHTIGT: &str = "FILIALANSICHT_NICHT_BERECHTIGT";

/// Wurde der Nur-Lesen-Modus verlangt? Nur exakt `--filialansicht` (kein Präfix, kein `=`).
pub fn requested_in<I: IntoIterator<Item = String>>(args: I) -> bool {
    args.into_iter().skip(1).any(|a| a == ARG)
}

pub fn requested() -> bool {
    requested_in(std::env::args())
}

#[derive(Clone, Debug, PartialEq)]
pub struct Ziel {
    pub filial_id: String,
    pub ordner: PathBuf,
    pub name: String,
}

/// Die drei Angaben nach `--filialansicht` — nur mit gültiger Filial-ID und passendem Ordnernamen.
pub fn ziel_aus<I: IntoIterator<Item = String>>(args: I) -> Option<Ziel> {
    let v: Vec<String> = args.into_iter().skip(1).collect();
    let i = v.iter().position(|a| a == ARG)?;
    let (id, ordner, name) = (v.get(i + 1)?, v.get(i + 2)?, v.get(i + 3)?);
    let ordner = PathBuf::from(ordner);
    if !fa::gueltige_filial_id(id) { return None; }
    if ordner.file_name().map(|n| n.to_string_lossy() != fa::filial_ordner_name(id)).unwrap_or(true) { return None; }
    Some(Ziel { filial_id: id.clone(), ordner, name: name.chars().take(80).collect() })
}

/// Kennung des Nur-Lesen-Prozesses: immer verschieden von der des Hauptprogramms.
pub fn viewer_identifier(base: &str) -> String {
    format!("{base}{IDENT_SUFFIX}")
}

/// Je Filiale eine eigene Kennung — getrenntes Profil, getrennte Sperre, mehrere Filialen gleichzeitig.
pub fn viewer_identifier_fuer(base: &str, filial_id: &str) -> String {
    format!("{base}{IDENT_SUFFIX}.{filial_id}")
}

/// Sicherheitsnetz: Ein Pfad des Nur-Lesen-Prozesses muss im Ordner der eigenen Kennung liegen.
fn assert_own_dir(dir: &Path, identifier: &str) -> Result<(), String> {
    let ok = dir.file_name().and_then(|n| n.to_str()) == Some(identifier)
        && (identifier.ends_with(IDENT_SUFFIX) || identifier.contains(&format!("{IDENT_SUFFIX}.")));
    if ok { Ok(()) } else { Err(format!("FILIALANSICHT_PFAD_NICHT_GETRENNT: {}", dir.display())) }
}

pub fn signal_senden(local_dir: &Path, signal: &str) {
    let _ = std::fs::write(local_dir.join(signal), b"1");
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
    local: PathBuf,
    ziel: Option<Ziel>,
    berechtigt: bool,
    geladen: Mutex<Option<Geladen>>,
}

struct Geladen {
    manifest: fa::Manifest,
    db: Vec<u8>,
    quelle: &'static str,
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

// ── Stufe 3: Schlüssel, Abzug, Fotos ─────────────────────────────────────────

fn ziel<'a>(s: &'a ViewerState) -> Result<&'a Ziel, String> {
    let z = s.ziel.as_ref().ok_or_else(|| "FILIALANSICHT_KEINE_FILIALE".to_string())?;
    if !s.berechtigt { return Err(E_NICHT_BERECHTIGT.into()); }
    Ok(z)
}

fn pfad_norm(p: &Path) -> String {
    p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// Berechtigt ist ein Start nur, wenn das Hauptprogramm dieser Installation (gleiche Basiskennung) die Filiale mit
/// genau diesem Ordner eingetragen hat — das tut nur ein ADMIN in den Einstellungen bzw. der Filialauswahl. Ohne
/// Eintrag: kein Entsperren, kein Abzug, keine Fotos (jeder Befehl geht über `ziel`).
pub fn berechtigt(basis_data_dir: &Path, z: &Ziel) -> bool {
    let Ok(b) = std::fs::read(basis_data_dir.join(crate::filialabzug_dienst::EXTERN)) else { return false };
    let Ok(liste) = serde_json::from_slice::<Vec<crate::filialabzug_dienst::ExterneFiliale>>(&b) else { return false };
    liste.iter().any(|f| f.filial_id == z.filial_id && pfad_norm(Path::new(&f.ordner)) == pfad_norm(&z.ordner))
}

fn schluesseldatei(s: &ViewerState, z: &Ziel) -> Option<fa::SchluesselDatei> {
    [z.ordner.join(fa::SCHLUESSEL_DATEI), s.local.join(OFFLINE_DIR).join(fa::SCHLUESSEL_DATEI)]
        .iter()
        .find_map(|p| std::fs::read(p).ok().and_then(|b| serde_json::from_slice::<fa::SchluesselDatei>(&b).ok()))
        .filter(|d| d.filial_id == z.filial_id)
}

fn lokaler_schluessel(s: &ViewerState) -> Option<fa::Datenschluessel> {
    let b = std::fs::read(s.local.join(SCHLUESSEL_LOKAL)).ok()?;
    fa::Datenschluessel::aus_bytes(&fa::dpapi_oeffnen(&b).ok()?).ok()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    filial_id: String,
    name: String,
    ordner: String,
    ordner_erreichbar: bool,
    entsperrt: bool,
    /// Die Filiale hat einen neuen Datenschlüssel: einmal das (neue) Passwort eingeben.
    neuer_schluessel: bool,
    app_version: String,
}

#[tauri::command]
fn filialansicht_info(app: tauri::AppHandle, state: tauri::State<'_, ViewerState>) -> Result<Info, String> {
    let z = ziel(&state)?;
    let lokal = lokaler_schluessel(&state);
    let datei = schluesseldatei(&state, z);
    let neuer = matches!((&lokal, &datei), (Some(l), Some(d)) if l.key_id != d.key_id);
    Ok(Info {
        filial_id: z.filial_id.clone(),
        name: z.name.clone(),
        ordner: z.ordner.display().to_string(),
        ordner_erreichbar: z.ordner.join(fa::SCHLUESSEL_DATEI).is_file(),
        entsperrt: lokal.is_some() && !neuer,
        neuer_schluessel: neuer,
        app_version: app.package_info().version.to_string(),
    })
}

#[tauri::command]
fn filialansicht_entsperren(state: tauri::State<'_, ViewerState>, passwort: String) -> Result<(), String> {
    let z = ziel(&state)?;
    let d = schluesseldatei(&state, z).ok_or("FILIALANSICHT_SCHLUESSELDATEI_FEHLT")?;
    let ds = fa::schluessel_entpacken(&d, &passwort)?;
    fa::atomar_schreiben(&state.local.join(SCHLUESSEL_LOKAL), &fa::dpapi_schuetzen(&ds.als_bytes())?)?;
    let _ = fa::atomar_schreiben(
        &state.local.join(OFFLINE_DIR).join(fa::SCHLUESSEL_DATEI),
        &serde_json::to_vec_pretty(&d).map_err(|e| e.to_string())?,
    );
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Geladenes {
    seq: u64,
    erstellt: String,
    filial_name: String,
    app_version: String,
    db_groesse: u64,
    quelle: &'static str,
    neu: bool,
    abgelehnt: Vec<String>,
}

/// Neuesten gültigen Abzug laden. Kandidaten: Filialordner und Offline-Kopien, nach Folgenummer absteigend; der
/// erste, der vollständig geprüft öffnet, gilt. Ein bereits geladener neuerer Stand wird nie ersetzt.
#[tauri::command]
async fn filialansicht_laden(app: tauri::AppHandle) -> Result<Geladenes, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ViewerState>();
        laden(&state)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn laden(state: &ViewerState) -> Result<Geladenes, String> {
    let z = ziel(state)?.clone();
    let ds = lokaler_schluessel(state).ok_or("FILIALANSICHT_GESPERRT")?;
    let offline = state.local.join(OFFLINE_DIR);
    let mut kandidaten: Vec<(u64, PathBuf, &'static str)> = fa::abzuege_auflisten(&z.ordner, &z.filial_id)
        .into_iter()
        .map(|(s, p)| (s, p, "drive"))
        .chain(fa::abzuege_auflisten(&offline, &z.filial_id).into_iter().map(|(s, p)| (s, p, "offline")))
        .collect();
    kandidaten.sort_by(|a, b| b.0.cmp(&a.0).then(a.2.cmp(b.2)));
    let bisher = state.geladen.lock().map_err(|_| "sperre")?.as_ref().map(|g| g.manifest.seq);
    let hoechste: u64 = std::fs::read_to_string(state.local.join(HOECHSTE_SEQ)).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    let mut abgelehnt = Vec::new();
    let mut schluessel_falsch = false;
    for (seq, pfad, quelle) in kandidaten {
        if let Some(b) = bisher {
            if seq <= b {
                // Der geladene Stand ist schon der neueste gültige.
                let g = state.geladen.lock().map_err(|_| "sperre")?;
                let g = g.as_ref().unwrap();
                return Ok(antwort(g, false, abgelehnt));
            }
        }
        let bytes = match std::fs::read(&pfad) { Ok(b) => b, Err(_) => continue };
        match fa::abzug_oeffnen(&bytes, &z.filial_id, &ds) {
            Ok((m, db)) => {
                if quelle == "drive" {
                    let ziel = offline.join(pfad.file_name().unwrap());
                    if !ziel.exists() { let _ = fa::atomar_schreiben(&ziel, &bytes); }
                    offline_aufraeumen(&offline, &z.filial_id);
                }
                if m.seq > hoechste { let _ = fa::atomar_schreiben(&state.local.join(HOECHSTE_SEQ), m.seq.to_string().as_bytes()); }
                let g = Geladen { manifest: m, db, quelle };
                let a = antwort(&g, true, abgelehnt);
                *state.geladen.lock().map_err(|_| "sperre")? = Some(g);
                return Ok(a);
            }
            Err(e) => {
                if e == fa::E_SCHLUESSEL { schluessel_falsch = true; }
                abgelehnt.push(format!("{} ({quelle}): {e}", pfad.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
            }
        }
    }
    if let Some(g) = state.geladen.lock().map_err(|_| "sperre")?.as_ref() {
        return Ok(antwort(g, false, abgelehnt));
    }
    if schluessel_falsch { return Err("FILIALANSICHT_NEUER_SCHLUESSEL".into()); }
    Err(if abgelehnt.is_empty() { "FILIALANSICHT_KEIN_ABZUG".into() } else { format!("FILIALANSICHT_KEIN_GUELTIGER_ABZUG: {}", abgelehnt.join("; ")) })
}

fn antwort(g: &Geladen, neu: bool, abgelehnt: Vec<String>) -> Geladenes {
    Geladenes {
        seq: g.manifest.seq,
        erstellt: g.manifest.erstellt.clone(),
        filial_name: g.manifest.filial_name.clone(),
        app_version: g.manifest.app_version.clone(),
        db_groesse: g.manifest.db_groesse,
        quelle: g.quelle,
        neu,
        abgelehnt,
    }
}

/// Offline: die drei neuesten Abzüge bleiben (verschlüsselt, so wie sie aus dem Ordner kamen).
fn offline_aufraeumen(offline: &Path, filial_id: &str) {
    for (_, p) in fa::abzuege_auflisten(offline, filial_id).into_iter().skip(fa::BEHALTEN) {
        let _ = std::fs::remove_file(p);
    }
}

#[tauri::command]
fn filialansicht_db(state: tauri::State<'_, ViewerState>) -> Result<tauri::ipc::Response, String> {
    ziel(&state)?;
    let g = state.geladen.lock().map_err(|_| "sperre")?;
    let g = g.as_ref().ok_or("FILIALANSICHT_NICHT_GELADEN")?;
    Ok(tauri::ipc::Response::new(g.db.clone()))
}

/// Foto entschlüsseln: Filialordner, sonst verschlüsselter Offline-Cache. Der Inhalt muss zum Hash passen.
fn foto_lesen(state: &ViewerState, scope: &str, hash: &str, ext: &str) -> Result<Vec<u8>, String> {
    let z = ziel(state)?;
    let rel = fa::foto_rel_pfad(scope, hash, ext).ok_or("MEDIA_INVALID_REQUEST")?;
    let ds = lokaler_schluessel(state).ok_or("FILIALANSICHT_GESPERRT")?;
    let drive = fa::foto_datei(&z.ordner, &rel);
    let cache = fa::foto_datei(&state.local.join(FOTO_CACHE_DIR), &rel);
    for (p, aus_drive) in [(drive, true), (cache.clone(), false)] {
        let Ok(enc) = std::fs::read(&p) else { continue };
        let Ok(bytes) = fa::foto_entschluesseln(&enc, &z.filial_id, &rel, &ds) else { continue };
        if fa::sha256_hex(&bytes) != hash.to_ascii_lowercase() { continue; }
        if aus_drive && !cache.exists() { let _ = fa::atomar_schreiben(&cache, &enc); }
        return Ok(bytes);
    }
    Err("MEDIA_NOT_FOUND".into())
}

#[tauri::command]
fn media_read_verified(
    state: tauri::State<'_, ViewerState>,
    tenant_scope: String,
    hash: String,
    extension: String,
) -> Result<crate::media::ingest::MediaBytes, String> {
    crate::media::raw_transport::json_read_allowed(&extension).map_err(|e| e.to_string())?;
    let bytes = foto_lesen(&state, &tenant_scope, &hash, &extension)?;
    Ok(crate::media::ingest::MediaBytes {
        byte_size: bytes.len(),
        hash,
        mime_type: crate::media::storage::stored_kind(&extension).map(|k| k.mime).unwrap_or("application/octet-stream").to_string(),
        extension,
        bytes,
    })
}

#[tauri::command]
fn media_read_verified_raw(
    state: tauri::State<'_, ViewerState>,
    tenant_scope: String,
    hash: String,
    extension: String,
) -> Result<tauri::ipc::Response, String> {
    Ok(tauri::ipc::Response::new(foto_lesen(&state, &tenant_scope, &hash, &extension)?))
}

/// Signale des Hauptprogramms (nach vorn / beenden). Halbsekündlich, nur zwei Dateien im eigenen Ordner.
fn signale_beobachten(app: tauri::AppHandle, local: PathBuf) {
    std::thread::Builder::new()
        .name("filialansicht-signale".into())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            if std::fs::remove_file(local.join(SIGNAL_ENDE)).is_ok() {
                app.exit(0);
                return;
            }
            if std::fs::remove_file(local.join(SIGNAL_VORN)).is_ok() {
                if let Some(w) = app.get_webview_window(WINDOW_LABEL) {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
        })
        .expect("signal-Faden");
}

/// Startet den Nur-Lesen-Prozess. Kehrt erst zurück, wenn er endet.
pub fn run(mut ctx: tauri::Context<tauri::Wry>) {
    let ziel = ziel_aus(std::env::args());
    let basis_ident = ctx.config().identifier.clone();
    let identifier = match &ziel {
        Some(z) => viewer_identifier_fuer(&ctx.config().identifier, &z.filial_id),
        None => viewer_identifier(&ctx.config().identifier),
    };
    ctx.config_mut().identifier = identifier.clone();
    // Das Fenster des Hauptprogramms wird NICHT automatisch erzeugt; wir bauen ein eigenes aus seiner Vorlage.
    let mut win = ctx.config().app.windows.first().cloned().unwrap_or_default();
    ctx.config_mut().app.windows.clear();
    win.label = WINDOW_LABEL.to_string();
    win.create = false;
    let init = match &ziel {
        Some(z) => {
            win.title = format!("LATAIF — {} (nur lesen)", z.name);
            win.url = WebviewUrl::App("index.html".into());
            format!(
                "window.__LATAIF_FILIALANSICHT__ = {};",
                serde_json::json!({ "filialId": z.filial_id, "name": z.name })
            )
        }
        None => {
            win.title = "LATAIF — Filialansicht (nur lesen)".to_string();
            win.url = WebviewUrl::App(ENTRY.into());
            "window.__LATAIF_FILIALANSICHT__ = true;".to_string()
        }
    };
    #[cfg(feature = "e2e")]
    {
        win.additional_browser_args = e2e_browser_args(win.additional_browser_args.take());
    }

    let result = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            filialansicht_status,
            filialansicht_info,
            filialansicht_entsperren,
            filialansicht_laden,
            filialansicht_db,
            media_read_verified,
            media_read_verified_raw
        ])
        .setup(move |app| {
            let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
            let local = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
            assert_own_dir(&data, &identifier)?;
            assert_own_dir(&local, &identifier)?;
            let basis_data = data.parent().map(|p| p.join(&basis_ident)).ok_or("FILIALANSICHT_KEIN_BASISORDNER")?;
            let berechtigt = ziel.as_ref().map(|z| berechtigt(&basis_data, z)).unwrap_or(false);
            if ziel.is_some() && !berechtigt { eprintln!("[filialansicht] Direktstart abgelehnt: Filiale nicht eingetragen"); }
            std::fs::create_dir_all(&local).map_err(|e| e.to_string())?;
            let lock = match instance_lock::try_acquire(&local) {
                Ok(l) => l,
                Err(instance_lock::LockError::HeldByAnotherProcess) => {
                    // Läuft schon: den laufenden nach vorn holen, dieser Start endet still.
                    signal_senden(&local, SIGNAL_VORN);
                    eprintln!("[filialansicht] läuft bereits — dieser Start endet ohne etwas zu öffnen");
                    app.handle().cleanup_before_exit();
                    std::process::exit(0);
                }
                Err(instance_lock::LockError::Io(e)) => return Err(format!("Instanzsperre: {e}").into()),
            };
            let _ = std::fs::remove_file(local.join(SIGNAL_ENDE));
            let _ = std::fs::remove_file(local.join(SIGNAL_VORN));
            let webview_data_dir = local.join(WEBVIEW_DIR);
            tauri::WebviewWindowBuilder::from_config(app.handle(), &win)?
                .data_directory(webview_data_dir.clone())
                .initialization_script(&init)
                .build()?;
            let lock_path = instance_lock::lock_path(&local);
            signale_beobachten(app.handle().clone(), local.clone());
            app.manage(ViewerState { webview_data_dir, _lock: lock, lock_path, local, ziel: ziel.clone(), berechtigt, geladen: Mutex::new(None) });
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
    fn direktstart_nur_fuer_eingetragene_filiale_mit_gleichem_ordner() {
        let basis = std::env::temp_dir().join(format!("lataif-berechtigt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&basis);
        std::fs::create_dir_all(&basis).unwrap();
        let id = "0fa6b017-be02-4ca3-b7cc-9eb73aebde07";
        let ordner = PathBuf::from(format!("C:\\Drive\\lataif-filiale-{id}"));
        let z = Ziel { filial_id: id.into(), ordner: ordner.clone(), name: "Yateem Center".into() };
        assert!(!berechtigt(&basis, &z), "ohne Liste: abgelehnt");
        let liste = |fid: &str, o: &str| format!(r#"[{{"filialId":"{fid}","name":"x","ordner":{}}}]"#, serde_json::to_string(o).unwrap());
        std::fs::write(basis.join(crate::filialabzug_dienst::EXTERN), liste("42c88ee8-6b51-416c-bd45-bcbd1d3cb14f", &ordner.to_string_lossy())).unwrap();
        assert!(!berechtigt(&basis, &z), "andere Filial-ID: abgelehnt");
        std::fs::write(basis.join(crate::filialabzug_dienst::EXTERN), liste(id, &format!("C:\\Anderswo\\lataif-filiale-{id}"))).unwrap();
        assert!(!berechtigt(&basis, &z), "gleiche ID, anderer Ordner: abgelehnt");
        std::fs::write(basis.join(crate::filialabzug_dienst::EXTERN), liste(id, &format!("c:/drive/lataif-filiale-{id}/"))).unwrap();
        assert!(berechtigt(&basis, &z), "eingetragen (Schreibweise egal): berechtigt");
        std::fs::write(basis.join(crate::filialabzug_dienst::EXTERN), b"kaputt").unwrap();
        assert!(!berechtigt(&basis, &z), "unlesbare Liste: abgelehnt");
        let _ = std::fs::remove_dir_all(&basis);
    }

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
        let f = "6f1d2c3b-4a59-4e8f-9d7c-1b2a3c4d5e6f";
        assert_eq!(viewer_identifier_fuer("com.lataif.app", f), format!("com.lataif.app.filialansicht.{f}"));
    }

    #[test]
    fn fremde_ordner_werden_abgelehnt() {
        let id = "com.lataif.app.filialansicht";
        assert!(assert_own_dir(Path::new(r"C:\Users\x\AppData\Roaming\com.lataif.app.filialansicht"), id).is_ok());
        assert!(assert_own_dir(Path::new(r"C:\Users\x\AppData\Roaming\com.lataif.app"), id).is_err());
        assert!(assert_own_dir(Path::new(r"E:\LATAIF\Data"), id).is_err());
        assert!(assert_own_dir(Path::new(r"C:\x\com.lataif.app"), "com.lataif.app").is_err());
        let f = "com.lataif.app.filialansicht.6f1d2c3b-4a59-4e8f-9d7c-1b2a3c4d5e6f";
        assert!(assert_own_dir(Path::new(&format!(r"C:\L\{f}")), f).is_ok());
    }

    #[test]
    fn ziel_nur_mit_gueltiger_filiale_und_passendem_ordner() {
        let f = "6f1d2c3b-4a59-4e8f-9d7c-1b2a3c4d5e6f";
        let a = |v: &[&str]| ziel_aus(v.iter().map(|s| s.to_string()));
        let ok = format!(r"G:\Meine Ablage\lataif-filiale-{f}");
        assert_eq!(a(&["x.exe", ARG, f, &ok, "Yateem Center"]).unwrap().name, "Yateem Center");
        assert!(a(&["x.exe", ARG]).is_none());
        assert!(a(&["x.exe", ARG, "../../x", &ok, "n"]).is_none());
        assert!(a(&["x.exe", ARG, f, r"E:\LATAIF\Data", "n"]).is_none());
    }
}
