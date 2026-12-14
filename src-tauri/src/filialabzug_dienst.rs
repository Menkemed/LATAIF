//! MULTI-BRANCH READ-ONLY — Stufe 2 (Filiale, Hauptprogramm) und die Owner-Seite der Stufe 5.
//!
//! Filiale:
//! * Einstellungen (einmalig, ADMIN): Austauschordner, Filialname, Passwort. Der Datenschlüssel liegt per DPAPI
//!   geschützt im eigenen LocalAppData; im Ordner liegt nur `schluessel.json` (mit dem Passwort verpackt).
//! * Nach jedem erfolgreichen Speichern kommt nur ein **Hinweis** (`filialabzug_hinweis`). Ein eigener Faden
//!   liest die gerade geschriebene `lataif.db` selbst (Lesezugriff mit Teilen-Löschen, stört das atomare
//!   Umbenennen des Speicherns nicht): höchstens alle 3 Minuten, nachlaufend, nur bei Änderung; dazu beim
//!   Schließen. Fehler blockieren nie die Arbeit, sie stehen nur im Status.
//!
//! Owner:
//! * Liste der externen Filialen (`filialen-extern.json` im eigenen AppData), „Stand vor X Minuten“ aus dem
//!   unverschlüsselten Kopf des neuesten Abzugs (kein Schlüssel nötig), Start/Vorholen des Nur-Lesen-Prozesses,
//!   Schließen aller Nur-Lesen-Prozesse vor einem Update.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::filialabzug as fa;

pub const TAKT: Duration = Duration::from_secs(180);
const KONFIG: &str = "filialabzug.json";
const SCHLUESSEL_LOKAL: &str = "filialabzug.key";
pub const EXTERN: &str = "filialen-extern.json";

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Konfig {
    pub format: u32,
    pub filial_id: String,
    pub filial_name: String,
    pub ordner: String,
    pub aktiv: bool,
    pub seq: u64,
    #[serde(default)]
    pub letzter_db_sha: String,
    #[serde(default)]
    pub foto_key_id: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Lauf {
    pub letzter_abzug: Option<String>,
    pub letzte_seq: Option<u64>,
    pub letzter_fehler: Option<String>,
    pub letzter_versuch: Option<String>,
    pub fotos_anzahl: u64,
    pub fotos_bytes: u64,
    pub abzug_bytes: u64,
    pub vorgemerkt: bool,
}

#[derive(Default)]
struct Innen {
    vorgemerkt: bool,
    sofort: bool,
    letzter_lauf: Option<Instant>,
    laeuft: bool,
    lauf: Lauf,
}

pub struct Dienst {
    innen: Mutex<Innen>,
    cv: Condvar,
    /// Ein Abzug zur Zeit — Faden, „Jetzt“ und Schließen teilen dieselbe Sperre.
    arbeit: Mutex<()>,
}

impl Dienst {
    pub fn neu() -> Arc<Self> {
        Arc::new(Self { innen: Mutex::new(Innen::default()), cv: Condvar::new(), arbeit: Mutex::new(()) })
    }
}

fn jetzt() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn konfig_pfad(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join(KONFIG))
}
fn schluessel_pfad(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(|e| e.to_string())?.join(SCHLUESSEL_LOKAL))
}

pub fn konfig_lesen(app: &tauri::AppHandle) -> Option<Konfig> {
    let b = std::fs::read(konfig_pfad(app).ok()?).ok()?;
    serde_json::from_slice(&b).ok()
}
fn konfig_schreiben(app: &tauri::AppHandle, k: &Konfig) -> Result<(), String> {
    fa::atomar_schreiben(&konfig_pfad(app)?, &serde_json::to_vec_pretty(k).map_err(|e| e.to_string())?)
}

fn datenschluessel_lesen(app: &tauri::AppHandle) -> Result<fa::Datenschluessel, String> {
    let b = std::fs::read(schluessel_pfad(app)?).map_err(|_| "FILIALABZUG_KEIN_SCHLUESSEL".to_string())?;
    fa::Datenschluessel::aus_bytes(&fa::dpapi_oeffnen(&b)?)
}
fn datenschluessel_schreiben(app: &tauri::AppHandle, ds: &fa::Datenschluessel) -> Result<(), String> {
    fa::atomar_schreiben(&schluessel_pfad(app)?, &fa::dpapi_schuetzen(&ds.als_bytes())?)
}

fn filial_dir(k: &Konfig) -> PathBuf {
    Path::new(&k.ordner).join(fa::filial_ordner_name(&k.filial_id))
}

/// Pfade des eigenen Bestands — nur auf dem Primary (dort gibt es `AppHandleState`).
fn eigene_pfade(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let s = app.try_state::<crate::AppHandleState>().ok_or("FILIALABZUG_NUR_PRIMARY")?;
    Ok((s.data_root.business_db(), s.data_root.media_root()))
}

/// Ordner tatsächlich lesbar und beschreibbar? Probedatei schreiben, zurücklesen, löschen.
fn ordner_pruefen(ordner: &Path) -> Result<(), String> {
    if !ordner.is_dir() { return Err("FILIALABZUG_ORDNER_NICHT_ERREICHBAR".into()); }
    let p = ordner.join(format!(".lataif-pruefung-{}", uuid::Uuid::new_v4().simple()));
    let inhalt = uuid::Uuid::new_v4().to_string();
    std::fs::write(&p, &inhalt).map_err(|_| "FILIALABZUG_ORDNER_NICHT_BESCHREIBBAR".to_string())?;
    let ok = std::fs::read_to_string(&p).map(|s| s == inhalt).unwrap_or(false);
    let _ = std::fs::remove_file(&p);
    if ok { Ok(()) } else { Err("FILIALABZUG_ORDNER_NICHT_LESBAR".into()) }
}

fn schluessel_datei_schreiben(k: &Konfig, ds: &fa::Datenschluessel, passwort: &str) -> Result<(), String> {
    let sd = fa::schluessel_verpacken(&k.filial_id, ds, passwort)?;
    fa::atomar_schreiben(&filial_dir(k).join(fa::SCHLUESSEL_DATEI), &serde_json::to_vec_pretty(&sd).map_err(|e| e.to_string())?)
}

// ── Fotos ────────────────────────────────────────────────────────────────────

/// Alle gespeicherten Mediendateien `<scope>/<hh>/<hash>.<ext>` (nur dieses Muster; alles andere bleibt unberührt).
fn medien_dateien(media_root: &Path) -> Vec<(String, PathBuf, u64)> {
    let mut v = Vec::new();
    for s in std::fs::read_dir(media_root).into_iter().flatten().flatten() {
        let scope = s.file_name().to_string_lossy().to_string();
        if !s.path().is_dir() || scope.starts_with('.') { continue; }
        for h in std::fs::read_dir(s.path()).into_iter().flatten().flatten() {
            let hh = h.file_name().to_string_lossy().to_string();
            if hh.len() != 2 || !h.path().is_dir() { continue; }
            for f in std::fs::read_dir(h.path()).into_iter().flatten().flatten() {
                let n = f.file_name().to_string_lossy().to_string();
                let Some((hash, ext)) = n.split_once('.') else { continue };
                if !hash.starts_with(&hh) { continue; }
                if let Some(rel) = fa::foto_rel_pfad(&scope, hash, ext) {
                    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                    v.push((rel, f.path(), len));
                }
            }
        }
    }
    v
}

/// Fehlende Fotos verschlüsselt ablegen; nach einem Schlüsselwechsel alle neu; verwaiste entfernen.
fn fotos_abgleichen(k: &mut Konfig, media_root: &Path, ds: &fa::Datenschluessel) -> Result<(u64, u64), String> {
    let dir = filial_dir(k);
    let alles_neu = k.foto_key_id != ds.key_id;
    let quelle = medien_dateien(media_root);
    let mut soll = std::collections::HashSet::new();
    let (mut n, mut bytes) = (0u64, 0u64);
    for (rel, pfad, len) in &quelle {
        let ziel = fa::foto_datei(&dir, rel);
        soll.insert(ziel.clone());
        n += 1;
        bytes += len;
        if ziel.exists() && !alles_neu { continue; }
        if ziel.exists() && std::fs::read(&ziel).ok().and_then(|b| fa::foto_key_id(&b)).as_deref() == Some(ds.key_id.as_str()) { continue; }
        let Ok(roh) = std::fs::read(pfad) else { continue };
        // Nur unbeschädigte Fotos: der Dateiname IST der Inhalt-Hash.
        let hash = rel.rsplit('/').next().and_then(|f| f.split('.').next()).unwrap_or("");
        if fa::sha256_hex(&roh) != hash { continue; }
        fa::atomar_schreiben(&ziel, &fa::foto_verschluesseln(&k.filial_id, rel, &roh, ds)?)?;
    }
    k.foto_key_id = ds.key_id.clone();
    // Verwaiste eigene Fotodateien (Quelle gelöscht) — nur `*.enc` unterhalb des eigenen `fotos/`.
    let fotos = dir.join(fa::FOTO_DIR);
    let mut stapel = vec![fotos];
    while let Some(d) = stapel.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let p = e.path();
            if p.is_dir() { stapel.push(p); continue; }
            let n = e.file_name().to_string_lossy().to_string();
            if n.ends_with(".enc") && !soll.contains(&p) { let _ = std::fs::remove_file(&p); }
        }
    }
    Ok((n, bytes))
}

// ── Abzug ────────────────────────────────────────────────────────────────────

/// Ein Abzug. `erzwingen` = auch ohne Änderung (Knopf „Jetzt“ bei gleichem Stand schreibt trotzdem nichts
/// Doppeltes: gleiche Prüfsumme und vorhandener Abzug → nichts zu tun).
pub fn abzug_ausfuehren(app: &tauri::AppHandle, dienst: &Dienst) -> Result<Option<u64>, String> {
    let _g = dienst.arbeit.lock().map_err(|_| "FILIALABZUG_SPERRE")?;
    let mut k = match konfig_lesen(app) { Some(k) if k.aktiv => k, _ => return Ok(None) };
    let (db_pfad, media_root) = eigene_pfade(app)?;
    let ds = datenschluessel_lesen(app)?;
    let ordner = PathBuf::from(&k.ordner);
    if !ordner.is_dir() { return Err("FILIALABZUG_ORDNER_NICHT_ERREICHBAR".into()); }
    let dir = filial_dir(&k);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if !dir.join(fa::SCHLUESSEL_DATEI).exists() { return Err("FILIALABZUG_SCHLUESSELDATEI_FEHLT".into()); }

    let db = std::fs::read(&db_pfad).map_err(|e| format!("FILIALABZUG_DB_LESEN: {e}"))?;
    if !db.starts_with(b"SQLite format 3\0") || db.len() % 512 != 0 { return Err("FILIALABZUG_DB_UNGUELTIG".into()); }
    let sha = fa::sha256_hex(&db);
    let neuester = fa::abzuege_auflisten(&dir, &k.filial_id).into_iter().next();

    let (fn_, fb) = fotos_abgleichen(&mut k, &media_root, &ds)?;
    let mut ergebnis = None;
    let unveraendert = sha == k.letzter_db_sha
        && neuester.as_ref().and_then(|(_, p)| std::fs::read(p).ok()).and_then(|b| fa::kopf_lesen(&b).ok()).map(|h| h.key_id == ds.key_id).unwrap_or(false);
    let mut groesse = 0;
    if !unveraendert {
        let seq = k.seq.max(neuester.as_ref().map(|x| x.0).unwrap_or(0)) + 1;
        let paket = fa::abzug_erstellen(&k.filial_id, &k.filial_name, seq, &jetzt(), &abzug_app_version(app), &db, &ds)?;
        // Erst prüfen, was geschrieben wird — ein ungültiger Abzug geht nie hinaus.
        fa::abzug_oeffnen(&paket, &k.filial_id, &ds)?;
        let ziel = dir.join(fa::abzug_dateiname(&k.filial_id, seq));
        if let Some(frei) = crate::volume_free_bytes(&ordner) {
            if frei < paket.len() as u64 * 2 { return Err("FILIALABZUG_SPEICHER_KNAPP".into()); }
        }
        fa::atomar_schreiben(&ziel, &paket)?;
        groesse = paket.len() as u64;
        k.seq = seq;
        k.letzter_db_sha = sha;
        ergebnis = Some(seq);
    }
    fa::aufraeumen(&dir, &k.filial_id, &ds.key_id);
    konfig_schreiben(app, &k)?;
    if let Ok(mut i) = dienst.innen.lock() {
        i.lauf.fotos_anzahl = fn_;
        i.lauf.fotos_bytes = fb;
        if let Some(s) = ergebnis {
            i.lauf.letzter_abzug = Some(jetzt());
            i.lauf.letzte_seq = Some(s);
            i.lauf.abzug_bytes = groesse;
        }
    }
    Ok(ergebnis)
}

fn lauf_protokollieren(dienst: &Dienst, r: &Result<Option<u64>, String>) {
    if let Ok(mut i) = dienst.innen.lock() {
        i.lauf.letzter_versuch = Some(jetzt());
        i.lauf.letzter_fehler = r.as_ref().err().cloned();
        i.letzter_lauf = Some(Instant::now());
    }
    if let Err(e) = r { eprintln!("[filialabzug] {e}"); }
}

/// Der Faden: nachlaufend (§9.3). Eine Änderung in der Sperrzeit wird vorgemerkt und spätestens zum nächsten
/// Taktzeitpunkt bereitgestellt — auch wenn danach nichts mehr passiert.
pub fn faden_starten(app: tauri::AppHandle, dienst: Arc<Dienst>) {
    std::thread::Builder::new()
        .name("filialabzug".into())
        .spawn(move || loop {
            let faellig = {
                let mut i = match dienst.innen.lock() { Ok(i) => i, Err(_) => return };
                loop {
                    if i.sofort || i.vorgemerkt {
                        let warten = if i.sofort { Duration::ZERO } else {
                            i.letzter_lauf.map(|t| TAKT.saturating_sub(t.elapsed())).unwrap_or(Duration::ZERO)
                        };
                        if warten.is_zero() { break; }
                        i = dienst.cv.wait_timeout(i, warten).map(|x| x.0).unwrap_or_else(|e| e.into_inner().0);
                    } else {
                        i = dienst.cv.wait(i).unwrap_or_else(|e| e.into_inner());
                    }
                }
                i.vorgemerkt = false;
                i.sofort = false;
                i.laeuft = true;
                true
            };
            if faellig {
                let r = abzug_ausfuehren(&app, &dienst);
                lauf_protokollieren(&dienst, &r);
                if let Ok(mut i) = dienst.innen.lock() { i.laeuft = false; }
                dienst.cv.notify_all();
            }
        })
        .expect("filialabzug-Faden");
}

/// Beim Schließen: ein vorgemerkter Abzug wird noch geschrieben (begrenzt; Fehler blockieren nie).
pub fn beim_schliessen(app: &tauri::AppHandle) {
    let Some(d) = app.try_state::<Arc<Dienst>>() else { return };
    let d = d.inner().clone();
    let offen = d.innen.lock().map(|i| i.vorgemerkt || i.laeuft).unwrap_or(false);
    if !offen || konfig_lesen(app).map(|k| !k.aktiv).unwrap_or(true) { return; }
    let (tx, rx) = std::sync::mpsc::channel();
    let app2 = app.clone();
    std::thread::spawn(move || {
        let r = abzug_ausfuehren(&app2, &d);
        lauf_protokollieren(&d, &r);
        let _ = tx.send(());
    });
    let _ = rx.recv_timeout(Duration::from_secs(20));
}

// ── Befehle: Filiale ─────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    eingerichtet: bool,
    konfig: Option<Konfig>,
    lauf: Lauf,
    ordner_erreichbar: bool,
    frei_bytes: Option<u64>,
    filial_ordner: Option<String>,
    primary: bool,
}

#[tauri::command]
pub fn filialabzug_status(app: tauri::AppHandle, dienst: tauri::State<'_, Arc<Dienst>>) -> Status {
    let k = konfig_lesen(&app);
    let mut lauf = dienst.innen.lock().map(|i| { let mut l = i.lauf.clone(); l.vorgemerkt = i.vorgemerkt; l }).unwrap_or_default();
    if lauf.letzte_seq.is_none() {
        if let Some(k) = &k {
            if let Some((s, p)) = fa::abzuege_auflisten(&filial_dir(k), &k.filial_id).into_iter().next() {
                lauf.letzte_seq = Some(s);
                lauf.letzter_abzug = std::fs::read(&p).ok().and_then(|b| fa::kopf_lesen(&b).ok()).map(|h| h.erstellt);
            }
        }
    }
    let ordner = k.as_ref().map(|k| PathBuf::from(&k.ordner));
    Status {
        eingerichtet: k.is_some() && schluessel_pfad(&app).map(|p| p.exists()).unwrap_or(false),
        ordner_erreichbar: ordner.as_ref().map(|o| o.is_dir()).unwrap_or(false),
        frei_bytes: ordner.as_ref().and_then(|o| crate::volume_free_bytes(o)),
        filial_ordner: k.as_ref().map(|k| filial_dir(k).to_string_lossy().to_string()),
        konfig: k.map(|mut k| { k.letzter_db_sha.clear(); k }),
        lauf,
        primary: app.try_state::<crate::AppHandleState>().is_some(),
    }
}

/// Einrichten (oder Ordner/Name ändern). Das Passwort ist nur beim ersten Einrichten nötig.
#[tauri::command]
pub fn filialabzug_einrichten(
    app: tauri::AppHandle,
    dienst: tauri::State<'_, Arc<Dienst>>,
    ordner: String,
    filial_name: String,
    passwort: Option<String>,
) -> Result<Status, String> {
    eigene_pfade(&app)?;
    let name = filial_name.trim();
    if name.is_empty() || name.chars().count() > 80 { return Err("FILIALABZUG_NAME_UNGUELTIG".into()); }
    let o = PathBuf::from(ordner.trim());
    if !o.is_absolute() { return Err("FILIALABZUG_ORDNER_NICHT_ERREICHBAR".into()); }
    ordner_pruefen(&o)?;
    let alt = konfig_lesen(&app);
    let mut k = alt.clone().unwrap_or_else(|| Konfig {
        format: fa::FORMAT,
        filial_id: uuid::Uuid::new_v4().to_string(),
        aktiv: true,
        ..Default::default()
    });
    k.ordner = o.to_string_lossy().to_string();
    k.filial_name = name.to_string();
    let ds = match datenschluessel_lesen(&app) {
        Ok(ds) if alt.is_some() => ds,
        _ => {
            let pw = passwort.as_deref().ok_or("FILIALABZUG_PASSWORT_FEHLT")?;
            let ds = fa::Datenschluessel::neu();
            // Erst verpacken (prüft das Passwort), dann schreiben: ein abgelehntes Passwort hinterlässt keinen Ordner.
            schluessel_datei_schreiben(&k, &ds, pw)?;
            datenschluessel_schreiben(&app, &ds)?;
            ds
        }
    };
    std::fs::create_dir_all(filial_dir(&k)).map_err(|e| e.to_string())?;
    if !filial_dir(&k).join(fa::SCHLUESSEL_DATEI).exists() {
        let pw = passwort.as_deref().ok_or("FILIALABZUG_PASSWORT_FEHLT")?;
        schluessel_datei_schreiben(&k, &ds, pw)?;
    }
    k.letzter_db_sha.clear();
    konfig_schreiben(&app, &k)?;
    vormerken(&dienst, true);
    Ok(filialabzug_status(app, dienst))
}

/// Passwortwechsel (§9.1): nur die Schlüsseldatei wird neu verpackt; Abzüge und Fotos bleiben lesbar.
/// `erneuern = true`: neuer Datenschlüssel (Passwort verraten) — Fotos und Abzüge folgen automatisch.
#[tauri::command]
pub fn filialabzug_passwort(
    app: tauri::AppHandle,
    dienst: tauri::State<'_, Arc<Dienst>>,
    passwort: String,
    erneuern: bool,
) -> Result<Status, String> {
    let k = konfig_lesen(&app).ok_or("FILIALABZUG_NICHT_EINGERICHTET")?;
    ordner_pruefen(Path::new(&k.ordner))?;
    {
        let _g = dienst.arbeit.lock().map_err(|_| "FILIALABZUG_SPERRE")?;
        let ds = if erneuern { fa::Datenschluessel::neu() } else { datenschluessel_lesen(&app)? };
        schluessel_datei_schreiben(&k, &ds, &passwort)?;
        if erneuern { datenschluessel_schreiben(&app, &ds)?; }
    }
    vormerken(&dienst, erneuern);
    Ok(filialabzug_status(app, dienst))
}

#[tauri::command]
pub fn filialabzug_aktiv(app: tauri::AppHandle, dienst: tauri::State<'_, Arc<Dienst>>, aktiv: bool) -> Result<Status, String> {
    let mut k = konfig_lesen(&app).ok_or("FILIALABZUG_NICHT_EINGERICHTET")?;
    k.aktiv = aktiv;
    konfig_schreiben(&app, &k)?;
    if aktiv { vormerken(&dienst, true); }
    Ok(filialabzug_status(app, dienst))
}

fn vormerken(dienst: &Dienst, sofort: bool) {
    if let Ok(mut i) = dienst.innen.lock() {
        i.vorgemerkt = true;
        if sofort { i.sofort = true; }
    }
    dienst.cv.notify_all();
}

/// Nach einem erfolgreichen Speichern: nur vormerken. Kostet nichts, blockiert nichts.
#[tauri::command]
pub fn filialabzug_hinweis(dienst: tauri::State<'_, Arc<Dienst>>) {
    vormerken(&dienst, false);
}

/// Knopf „Jetzt erstellen“: sofort, und wartet auf das Ergebnis.
#[tauri::command]
pub async fn filialabzug_jetzt(app: tauri::AppHandle, dienst: tauri::State<'_, Arc<Dienst>>) -> Result<Status, String> {
    let d = dienst.inner().clone();
    let app2 = app.clone();
    let r = tauri::async_runtime::spawn_blocking(move || {
        let r = abzug_ausfuehren(&app2, &d);
        lauf_protokollieren(&d, &r);
        r
    })
    .await
    .map_err(|e| e.to_string())?;
    r?;
    Ok(filialabzug_status(app, dienst))
}

// ── Befehle: Owner (externe Filialen) ────────────────────────────────────────

/// App-Version im Manifest. Nur im E2E-Build (Testmerkmal, Umgebungsvariable direkt darunter) vorgebbar (Nachweis: andere
/// Versionsnummern erzwingen kein Update der lesenden Filiale).
fn abzug_app_version(app: &tauri::AppHandle) -> String {
    #[cfg(feature = "e2e")]
    if let Ok(v) = std::env::var("LATAIF_E2E_ABZUG_APPVERSION") { if !v.is_empty() { return v; } }
    app.package_info().version.to_string()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExterneFiliale {
    pub filial_id: String,
    pub name: String,
    /// Der Filialordner `lataif-filiale-<id>` selbst.
    pub ordner: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExterneFilialeStand {
    #[serde(flatten)]
    filiale: ExterneFiliale,
    erreichbar: bool,
    stand: Option<String>,
    seq: Option<u64>,
    offen: bool,
}

fn extern_pfad(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join(EXTERN))
}
fn extern_lesen(app: &tauri::AppHandle) -> Vec<ExterneFiliale> {
    extern_pfad(app).ok().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Ordner des Nur-Lesen-Prozesses einer Filiale (LocalAppData, eigene Kennung).
fn viewer_local_dir(app: &tauri::AppHandle, filial_id: &str) -> Option<PathBuf> {
    let own = app.path().app_local_data_dir().ok()?;
    let ident = crate::filialansicht::viewer_identifier_fuer(&app.config().identifier, filial_id);
    Some(own.parent()?.join(ident))
}

fn viewer_offen(app: &tauri::AppHandle, filial_id: &str) -> bool {
    viewer_local_dir(app, filial_id).map(|d| crate::instance_lock::gehalten(&d)).unwrap_or(false)
}

#[tauri::command]
pub fn filialen_extern_liste(app: tauri::AppHandle) -> Vec<ExterneFilialeStand> {
    extern_lesen(&app)
        .into_iter()
        .map(|f| {
            let dir = PathBuf::from(&f.ordner);
            let kopf = fa::abzuege_auflisten(&dir, &f.filial_id)
                .into_iter()
                .find_map(|(_, p)| {
                    let mut b = vec![0u8; 4096];
                    let n = std::io::Read::read(&mut std::fs::File::open(p).ok()?, &mut b).ok()?;
                    fa::kopf_lesen_teil(&b[..n])
                });
            ExterneFilialeStand {
                erreichbar: dir.join(fa::SCHLUESSEL_DATEI).is_file(),
                stand: kopf.as_ref().map(|k| k.erstellt.clone()),
                seq: kopf.map(|k| k.seq),
                offen: viewer_offen(&app, &f.filial_id),
                filiale: f,
            }
        })
        .collect()
}

/// Filiale eintragen: Ordner = der Filialordner (oder dessen übergeordneter Austauschordner mit genau einer
/// Filiale). Die Filial-ID kommt aus `schluessel.json`, nie aus einer Eingabe.
#[tauri::command]
pub fn filialen_extern_hinzufuegen(app: tauri::AppHandle, ordner: String, name: String) -> Result<Vec<ExterneFilialeStand>, String> {
    let name = name.trim().to_string();
    if name.is_empty() || name.chars().count() > 80 { return Err("FILIALABZUG_NAME_UNGUELTIG".into()); }
    let o = PathBuf::from(ordner.trim());
    let dir = if o.join(fa::SCHLUESSEL_DATEI).is_file() {
        o
    } else {
        let kandidaten: Vec<PathBuf> = std::fs::read_dir(&o)
            .map_err(|_| "FILIALABZUG_ORDNER_NICHT_ERREICHBAR".to_string())?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.join(fa::SCHLUESSEL_DATEI).is_file()
                && p.file_name().map(|n| n.to_string_lossy().starts_with("lataif-filiale-")).unwrap_or(false))
            .collect();
        match kandidaten.len() {
            1 => kandidaten.into_iter().next().unwrap(),
            0 => return Err("FILIALABZUG_KEINE_FILIALE_IM_ORDNER".into()),
            _ => return Err("FILIALABZUG_MEHRERE_FILIALEN_IM_ORDNER".into()),
        }
    };
    let sd: fa::SchluesselDatei = serde_json::from_slice(&std::fs::read(dir.join(fa::SCHLUESSEL_DATEI)).map_err(|e| e.to_string())?)
        .map_err(|_| fa::E_BESCHAEDIGT.to_string())?;
    if !fa::gueltige_filial_id(&sd.filial_id) || dir.file_name().map(|n| n.to_string_lossy() != fa::filial_ordner_name(&sd.filial_id)).unwrap_or(true) {
        return Err(fa::E_FREMD.into());
    }
    let mut l = extern_lesen(&app);
    if l.iter().any(|f| f.filial_id == sd.filial_id) { return Err("FILIALABZUG_FILIALE_SCHON_EINGETRAGEN".into()); }
    l.push(ExterneFiliale { filial_id: sd.filial_id, name, ordner: dir.to_string_lossy().to_string() });
    fa::atomar_schreiben(&extern_pfad(&app)?, &serde_json::to_vec_pretty(&l).map_err(|e| e.to_string())?)?;
    Ok(filialen_extern_liste(app))
}

#[tauri::command]
pub fn filialen_extern_entfernen(app: tauri::AppHandle, filial_id: String) -> Result<Vec<ExterneFilialeStand>, String> {
    let l: Vec<ExterneFiliale> = extern_lesen(&app).into_iter().filter(|f| f.filial_id != filial_id).collect();
    fa::atomar_schreiben(&extern_pfad(&app)?, &serde_json::to_vec_pretty(&l).map_err(|e| e.to_string())?)?;
    Ok(filialen_extern_liste(app))
}

#[tauri::command]
pub fn filialen_extern_umbenennen(app: tauri::AppHandle, filial_id: String, name: String) -> Result<Vec<ExterneFilialeStand>, String> {
    let name = name.trim().to_string();
    if name.is_empty() || name.chars().count() > 80 { return Err("FILIALABZUG_NAME_UNGUELTIG".into()); }
    let mut l = extern_lesen(&app);
    for f in l.iter_mut().filter(|f| f.filial_id == filial_id) { f.name = name.clone(); }
    fa::atomar_schreiben(&extern_pfad(&app)?, &serde_json::to_vec_pretty(&l).map_err(|e| e.to_string())?)?;
    Ok(filialen_extern_liste(app))
}

/// Startet den Nur-Lesen-Prozess dieser Filiale — oder holt den laufenden nach vorn.
#[tauri::command]
pub fn filialansicht_oeffnen(app: tauri::AppHandle, filial_id: String) -> Result<(), String> {
    let f = extern_lesen(&app).into_iter().find(|f| f.filial_id == filial_id).ok_or("FILIALABZUG_FILIALE_UNBEKANNT")?;
    if !fa::gueltige_filial_id(&f.filial_id) { return Err(fa::E_FREMD.into()); }
    if let Some(d) = viewer_local_dir(&app, &f.filial_id) {
        if crate::instance_lock::gehalten(&d) {
            crate::filialansicht::signal_senden(&d, crate::filialansicht::SIGNAL_VORN);
            return Ok(());
        }
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    std::process::Command::new(exe)
        .arg(crate::filialansicht::ARG)
        .arg(&f.filial_id)
        .arg(&f.ordner)
        .arg(&f.name)
        .spawn()
        .map_err(|e| format!("FILIALANSICHT_START: {e}"))?;
    Ok(())
}

/// Vor einem Update: alle Nur-Lesen-Prozesse beenden lassen und warten, bis ihre Sperren frei sind.
#[tauri::command]
pub async fn filialansichten_schliessen(app: tauri::AppHandle) -> Result<u32, String> {
    let own = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let praefix = format!("{}{}", app.config().identifier, crate::filialansicht::IDENT_SUFFIX);
    let dirs: Vec<PathBuf> = std::fs::read_dir(own.parent().ok_or("kein Ordner")?)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(&praefix))
        .map(|e| e.path())
        .filter(|d| crate::instance_lock::gehalten(d))
        .collect();
    for d in &dirs { crate::filialansicht::signal_senden(d, crate::filialansicht::SIGNAL_ENDE); }
    tauri::async_runtime::spawn_blocking(move || {
        let bis = Instant::now() + Duration::from_secs(15);
        while Instant::now() < bis && dirs.iter().any(|d| crate::instance_lock::gehalten(d)) {
            std::thread::sleep(Duration::from_millis(200));
        }
        if dirs.iter().any(|d| crate::instance_lock::gehalten(d)) { Err("FILIALANSICHT_NICHT_BEENDET".to_string()) } else { Ok(dirs.len() as u32) }
    })
    .await
    .map_err(|e| e.to_string())?
}
