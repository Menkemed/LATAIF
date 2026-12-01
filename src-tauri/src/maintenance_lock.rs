//! A2-WARTUNG — Startsperre für eine OFFLINE-Wartung des Datenordners (z. B.
//! `scripts/maint/changelog-schlankung.mjs`).
//!
//! Anders als der Wartungsmodus in `maintenance.rs` (nur im Speicher, endet mit jedem Neustart) läuft eine
//! Offline-Wartung, während die App GESCHLOSSEN ist, und ändert beide Datenbanken nacheinander. Bricht sie ab
//! (Absturz, Stromausfall), darf die App nicht auf einem halb gewarteten Stand starten — und vor allem keinen
//! Sync-Server öffnen, über den PC2 oder das Handy schreiben könnten.
//!
//! Das Signal ist eine Datei im Datenordner: `WARTUNG-LAEUFT.lock`. Das Werkzeug legt sie VOR dem ersten
//! Schreiben exklusiv an und entfernt sie erst, nachdem der Gesamtnachweis bestanden ist (oder über
//! `freigeben` nach geprüftem Zustand). Ein Zurückspielen des Sicherungssatzes ersetzt den Datenordner und
//! damit auch die Sperre. Ein Absturz entfernt sie nie.
//!
//! Beim Start (lib.rs, `setup`): unmittelbar nach dem Auflösen des Datenorts — vor Aufräumen, Restore-
//! Recovery, geplantem Restore/Backup, Staging-GC, jeder Datenbank, dem Sync-/Mobile-Server und dem Fenster-
//! inhalt. Fail-closed: lässt sich nicht feststellen, ob die Datei existiert, gilt das als gesperrt.

use std::path::Path;

/// Name der Sperrdatei im Datenordner.
pub const LOCK_FILENAME: &str = "WARTUNG-LAEUFT.lock";

#[derive(Debug, PartialEq, Eq)]
pub enum MaintenanceState {
    /// Keine Offline-Wartung offen.
    Free,
    /// Sperre vorhanden (oder ihr Zustand nicht feststellbar) — mit kurzer, protokollsicherer Angabe.
    Locked(String),
}

/// Liegt im Datenordner eine Offline-Wartungssperre?
pub fn state(data_root: &Path) -> MaintenanceState {
    let p = data_root.join(LOCK_FILENAME);
    match std::fs::symlink_metadata(&p) {
        Ok(_) => {
            // Nur der Stand aus der Datei („vorbereitung", „laeuft", …) — nie Pfade oder Inhalte weitergeben.
            let stand = std::fs::read_to_string(&p)
                .ok()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .and_then(|v| v.get("stand").and_then(|x| x.as_str()).map(|x| x.to_string()))
                .filter(|s| s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
                .unwrap_or_else(|| "unbekannt".to_string());
            MaintenanceState::Locked(format!("stand={stand}"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => MaintenanceState::Free,
        Err(e) => MaintenanceState::Locked(format!("lock state unreadable: {}", e.kind())),
    }
}

// ── P1-WARTUNG (01.12.2026) — Datenordner-Sperre „App aktiv" ───────────────────────────────────────────
// Die Gegenrichtung zur Startsperre oben: Solange eine LATAIF-App mit diesem Datenordner arbeitet, hält sie
// `LATAIF-AKTIV.lock` im Datenordner EXKLUSIV offen (Freigabemodus 0, wie instance_lock.rs). Jedes Wartungs-
// werkzeug (scripts/maint/datenordner-sperre.mjs) versucht die Datei zu öffnen — scheitert das mit einer
// Freigabeverletzung, läuft eine App und das Werkzeug bricht ab. Windows gibt den Griff mit dem Prozessende
// frei, auch nach einem Absturz: eine liegengebliebene Datei ohne Prozess sperrt nichts (keine verwaiste Sperre).
//
// Anders als die Instanzsperre (lokales AppData je Windows-Benutzer) sitzt diese im DATENORDNER — sie gilt also
// auch für einen zweiten Windows-Benutzer auf demselben Datenordner und unabhängig vom Prozessnamen.
//
// Reihenfolge beim Start (lib.rs): ZUERST diese Sperre nehmen, DANN die Wartungssperre prüfen. Das Werkzeug macht
// es umgekehrt: ZUERST `WARTUNG-LAEUFT.lock` exklusiv anlegen, DANN diese Datei prüfen. Bei jedem zeitlichen
// Ineinander sieht mindestens eine Seite die andere — App und Wartung können nie gleichzeitig weiterlaufen.
// Umzug und Sicherung tragen die Datei nicht mit (data_root_move.rs `excluded`, manuelle-sicherung.mjs).

/// Name der „App aktiv"-Sperrdatei im Datenordner.
pub const ACTIVE_FILENAME: &str = "LATAIF-AKTIV.lock";

/// Die Datenordner-Sperre nehmen; wartet bis `wait`, solange ein anderer Prozess sie hält (Neustart, oder ein
/// Werkzeug prüft gerade für einen Augenblick). Ein technischer Fehler wird sofort gemeldet (fail-closed).
pub fn hold_active(
    data_root: &Path,
    wait: std::time::Duration,
    step: std::time::Duration,
) -> Result<crate::instance_lock::InstanceLock, crate::instance_lock::LockError> {
    use crate::instance_lock::{try_acquire_file, LockError};
    if !data_root.is_dir() {
        return Err(LockError::Io("data folder missing".into()));
    }
    let deadline = std::time::Instant::now() + wait;
    loop {
        match try_acquire_file(data_root.join(ACTIVE_FILENAME)) {
            Err(LockError::HeldByAnotherProcess) if std::time::Instant::now() < deadline => std::thread::sleep(step),
            other => return other,
        }
    }
}

/// Startabbruch: ein anderer Prozess hält den Datenordner.
pub const ACTIVE_HELD_MESSAGE: &str = "This data folder is already in use by another LATAIF program (for example under another \
Windows user) or a maintenance tool is checking it.\n\nClose the other program, or wait until the maintenance has finished, then start LATAIF again.";

/// Der Satz für den Menschen (Startabbruch).
pub const BLOCKING_MESSAGE: &str = "A data maintenance run on this computer is in progress or was interrupted.\n\n\
LATAIF does not start until it is finished, so that no window, phone or second PC can work on half-maintained data.\n\n\
Finish it with the maintenance tool (\"fortsetzen\" or \"freigeben\"), or restore the backup set that was taken before it.";

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("lataif-maint-lock-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn free_without_file() {
        let d = tmp("free");
        assert_eq!(state(&d), MaintenanceState::Free);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn locked_with_file_and_reports_only_the_stage() {
        let d = tmp("held");
        std::fs::write(d.join(LOCK_FILENAME), r#"{"werkzeug":"changelog-schlankung/1","stand":"laeuft","journal":"C:\\secret\\x.json"}"#).unwrap();
        assert_eq!(state(&d), MaintenanceState::Locked("stand=laeuft".into()));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn locked_even_when_empty_or_garbled() {
        // Ein Absturz mitten im Anlegen kann eine leere oder halbe Datei hinterlassen — sie sperrt trotzdem.
        let d = tmp("garbled");
        std::fs::write(d.join(LOCK_FILENAME), "").unwrap();
        assert_eq!(state(&d), MaintenanceState::Locked("stand=unbekannt".into()));
        std::fs::write(d.join(LOCK_FILENAME), "{\"stand\":\"x y/../z\"").unwrap();
        assert_eq!(state(&d), MaintenanceState::Locked("stand=unbekannt".into()));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn locked_when_the_name_is_a_directory() {
        let d = tmp("dir");
        std::fs::create_dir_all(d.join(LOCK_FILENAME)).unwrap();
        assert!(matches!(state(&d), MaintenanceState::Locked(_)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn startup_checks_the_lock_before_any_recovery_database_or_server() {
        let src = include_str!("lib.rs");
        let lock = src.find("maintenance_lock::state(").expect("lib.rs checks the maintenance lock");
        for later in [
            "data_root_move::cleanup_stale_control_copies(",
            "media::restore_recovery::recover(",
            "media::restore::execute_pending_restore(",
            "media::backup::execute_pending_backup(",
        ] {
            let at = src.find(later).unwrap_or_else(|| panic!("{later} not found in lib.rs"));
            assert!(lock < at, "maintenance lock must be checked before {later}");
        }
        let root = src.find("data_root_move::resolve_with_pending_move(&locator_dir)").expect("data root resolution");
        assert!(root < lock, "the lock lives in the resolved data root");
        // P1: die „App aktiv"-Sperre wird VOR der Prüfung der Wartungssperre genommen (Gegenstück zum Werkzeug).
        let active = src.find("maintenance_lock::hold_active(").expect("lib.rs takes the data-folder lock");
        assert!(root < active && active < lock, "active lock: after root resolution, before the maintenance check");
        assert!(src.contains("app.manage(DataRootLockState("), "held for the whole process lifetime");
    }

    #[cfg(windows)]
    #[test]
    fn active_lock_is_exclusive_released_on_drop_and_a_leftover_file_locks_nothing() {
        use std::time::Duration;
        let d = tmp("active");
        // liegengebliebene Datei ohne Prozess (z. B. nach Absturz) → sperrt nicht
        std::fs::write(d.join(ACTIVE_FILENAME), "").unwrap();
        let first = hold_active(&d, Duration::ZERO, Duration::from_millis(10)).expect("free");
        // Ein Werkzeug sieht die Sperre: normales Öffnen scheitert mit Freigabeverletzung (32)
        let probe = std::fs::OpenOptions::new().read(true).write(true).open(d.join(ACTIVE_FILENAME));
        assert_eq!(probe.unwrap_err().raw_os_error(), Some(32));
        assert_eq!(
            hold_active(&d, Duration::from_millis(100), Duration::from_millis(20)).unwrap_err(),
            crate::instance_lock::LockError::HeldByAnotherProcess
        );
        drop(first);
        assert!(std::fs::OpenOptions::new().read(true).write(true).open(d.join(ACTIVE_FILENAME)).is_ok());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn active_lock_never_creates_a_missing_data_folder() {
        let d = tmp("missing").join("nicht-da");
        assert!(matches!(
            hold_active(&d, std::time::Duration::ZERO, std::time::Duration::from_millis(10)),
            Err(crate::instance_lock::LockError::Io(_))
        ));
        assert!(!d.exists());
    }
}
