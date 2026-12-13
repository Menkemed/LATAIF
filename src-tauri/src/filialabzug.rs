//! MULTI-BRANCH READ-ONLY — Stufe 1: Paketformat der Filialabzüge (Plan V4 §4 Stufe 1, §9).
//!
//! Reines Format ohne App-Zustand (testbar):
//!
//! * **Umschlag-Verschlüsselung (§9.1):** Ein zufälliger 256-Bit-**Datenschlüssel** verschlüsselt Abzüge und Fotos
//!   (AES-256-GCM). Das Filial-Passwort verschlüsselt nur diesen Datenschlüssel (argon2id → AES-256-GCM) in
//!   `schluessel.json`. Passwortwechsel = nur `schluessel.json` neu; Schlüssel erneuern = neuer Datenschlüssel.
//! * **Abzug:** `MAGIC | Kopf-JSON | \n | Geheimtext`. Der Kopf (Filial-ID, Schlüssel-ID, Folgenummer, Nonce) ist als
//!   AAD authentifiziert; das **Manifest liegt im** Geheimtext (§2), daneben die gepackte Datenbank.
//! * **Dateinamen eindeutig** (`abzug-<filialId>-<folge>.lataif`), nie umbenannt, nie überschrieben (§9.4).
//! * **Fotos:** je Datei verschlüsselt unter `fotos/<scope>/<hh>/<hash>.<ext>.enc`, Pfad als AAD gebunden.
//! * **Aufräumen:** nur eigene Abzüge der eigenen Filial-ID; die drei neuesten gültigen bleiben.
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const FORMAT: u32 = 1;
const MAGIC: &[u8] = b"LATAIF-FILIALABZUG/1\n";
const FOTO_MAGIC: &[u8] = b"LATAIF-FILIALFOTO/1\n";
pub const SCHLUESSEL_DATEI: &str = "schluessel.json";
pub const FOTO_DIR: &str = "fotos";
/// So viele gültige Abzüge bleiben liegen (§2).
pub const BEHALTEN: usize = 3;

pub const E_PASSWORT: &str = "FILIALABZUG_FALSCHES_PASSWORT";
pub const E_BESCHAEDIGT: &str = "FILIALABZUG_BESCHAEDIGT";
pub const E_FREMD: &str = "FILIALABZUG_FREMDE_FILIALE";
pub const E_FORMAT: &str = "FILIALABZUG_NEUERES_FORMAT";
pub const E_SCHLUESSEL: &str = "FILIALABZUG_SCHLUESSEL_PASST_NICHT";

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// Ordner einer Filiale im Austauschordner. Die ID ist eine UUID — dauerhaft, unabhängig vom Namen (§9.4).
pub fn filial_ordner_name(filial_id: &str) -> String {
    format!("lataif-filiale-{filial_id}")
}

pub fn gueltige_filial_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).map(|u| u.hyphenated().to_string() == id).unwrap_or(false)
}

pub fn abzug_dateiname(filial_id: &str, seq: u64) -> String {
    format!("abzug-{filial_id}-{seq:012}.lataif")
}

/// Folgenummer aus einem Dateinamen — nur für Dateien GENAU dieser Filiale.
pub fn seq_aus_dateiname(name: &str, filial_id: &str) -> Option<u64> {
    let rest = name.strip_prefix(&format!("abzug-{filial_id}-"))?.strip_suffix(".lataif")?;
    if rest.len() != 12 || !rest.bytes().all(|b| b.is_ascii_digit()) { return None; }
    rest.parse().ok()
}

pub fn sha256_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

// ── Schlüssel ────────────────────────────────────────────────────────────────

#[derive(Clone)]
pub struct Datenschluessel {
    pub key_id: String,
    key: [u8; 32],
}

impl std::fmt::Debug for Datenschluessel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Datenschluessel({})", self.key_id)
    }
}

impl Datenschluessel {
    pub fn neu() -> Self {
        use rand::RngCore;
        let mut key = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut key);
        Self { key_id: uuid::Uuid::new_v4().to_string(), key }
    }
    /// Nur für den geschützten lokalen Speicher (DPAPI) der eigenen Filiale.
    pub fn als_bytes(&self) -> Vec<u8> {
        let mut v = self.key_id.as_bytes().to_vec();
        v.push(b'|');
        v.extend_from_slice(&self.key);
        v
    }
    pub fn aus_bytes(b: &[u8]) -> Result<Self, String> {
        let pos = b.iter().position(|&c| c == b'|').ok_or(E_BESCHAEDIGT)?;
        let key: [u8; 32] = b[pos + 1..].try_into().map_err(|_| E_BESCHAEDIGT.to_string())?;
        Ok(Self { key_id: String::from_utf8(b[..pos].to_vec()).map_err(|_| E_BESCHAEDIGT.to_string())?, key })
    }
    fn cipher(&self) -> aes_gcm::Aes256Gcm {
        aes_gcm::Aes256Gcm::new_from_slice(&self.key).expect("32-Byte-Schlüssel")
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Kdf {
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
    pub salt: String,
}

impl Kdf {
    pub fn neu() -> Self {
        use rand::RngCore;
        let mut salt = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut salt);
        Self { m_kib: 19 * 1024, t: 2, p: 1, salt: B64.encode(salt) }
    }
    fn ableiten(&self, passwort: &str) -> Result<[u8; 32], String> {
        if self.m_kib > 256 * 1024 || self.t > 10 || self.p > 8 { return Err(E_BESCHAEDIGT.into()); }
        let salt = B64.decode(&self.salt).map_err(|_| E_BESCHAEDIGT.to_string())?;
        let params = argon2::Params::new(self.m_kib, self.t, self.p, Some(32)).map_err(|_| E_BESCHAEDIGT.to_string())?;
        let a2 = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
        let mut out = [0u8; 32];
        a2.hash_password_into(passwort.as_bytes(), &salt, &mut out).map_err(|_| E_BESCHAEDIGT.to_string())?;
        Ok(out)
    }
}

/// `schluessel.json` im Filialordner: der Datenschlüssel, verschlüsselt mit dem Filial-Passwort.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SchluesselDatei {
    pub format: u32,
    pub filial_id: String,
    pub key_id: String,
    pub kdf: Kdf,
    pub nonce: String,
    pub verpackt: String,
}

fn aad_schluessel(filial_id: &str, key_id: &str) -> Vec<u8> {
    format!("lataif-filialschluessel|{filial_id}|{key_id}").into_bytes()
}

fn neue_nonce() -> [u8; 12] {
    use rand::RngCore;
    let mut n = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut n);
    n
}

pub fn schluessel_verpacken(filial_id: &str, ds: &Datenschluessel, passwort: &str) -> Result<SchluesselDatei, String> {
    if passwort.chars().count() < 8 { return Err("FILIALABZUG_PASSWORT_ZU_KURZ".into()); }
    let kdf = Kdf::neu();
    let kek = kdf.ableiten(passwort)?;
    let nonce = neue_nonce();
    let c = aes_gcm::Aes256Gcm::new_from_slice(&kek).map_err(|_| E_BESCHAEDIGT.to_string())?;
    let ct = c
        .encrypt((&nonce).into(), Payload { msg: &ds.key, aad: &aad_schluessel(filial_id, &ds.key_id) })
        .map_err(|_| E_BESCHAEDIGT.to_string())?;
    Ok(SchluesselDatei {
        format: FORMAT,
        filial_id: filial_id.to_string(),
        key_id: ds.key_id.clone(),
        kdf,
        nonce: B64.encode(nonce),
        verpackt: B64.encode(ct),
    })
}

pub fn schluessel_entpacken(d: &SchluesselDatei, passwort: &str) -> Result<Datenschluessel, String> {
    if d.format > FORMAT { return Err(E_FORMAT.into()); }
    let kek = d.kdf.ableiten(passwort)?;
    let nonce: [u8; 12] = B64.decode(&d.nonce).ok().and_then(|v| v.try_into().ok()).ok_or(E_BESCHAEDIGT)?;
    let ct = B64.decode(&d.verpackt).map_err(|_| E_BESCHAEDIGT.to_string())?;
    let c = aes_gcm::Aes256Gcm::new_from_slice(&kek).map_err(|_| E_BESCHAEDIGT.to_string())?;
    let key = c
        .decrypt((&nonce).into(), Payload { msg: &ct, aad: &aad_schluessel(&d.filial_id, &d.key_id) })
        .map_err(|_| E_PASSWORT.to_string())?;
    let key: [u8; 32] = key.try_into().map_err(|_| E_BESCHAEDIGT.to_string())?;
    Ok(Datenschluessel { key_id: d.key_id.clone(), key })
}

// ── Abzug ────────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Kopf {
    pub format: u32,
    pub filial_id: String,
    pub key_id: String,
    pub seq: u64,
    pub erstellt: String,
    pub nonce: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: u32,
    pub filial_id: String,
    pub filial_name: String,
    pub seq: u64,
    pub erstellt: String,
    pub app_version: String,
    pub db_sha256: String,
    pub db_groesse: u64,
}

fn packen(b: &[u8]) -> Vec<u8> {
    let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    e.write_all(b).expect("gzip in Vec");
    e.finish().expect("gzip in Vec")
}

fn entpacken(b: &[u8], max: u64) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(b).take(max + 1).read_to_end(&mut out).map_err(|_| E_BESCHAEDIGT.to_string())?;
    if out.len() as u64 > max { return Err(E_BESCHAEDIGT.into()); }
    Ok(out)
}

/// Kopf-Zeile und Rest trennen (ohne Entschlüsselung — für Auflistung und Auswahl).
fn teilen<'a>(bytes: &'a [u8], magic: &[u8]) -> Result<(&'a [u8], &'a [u8]), String> {
    let rest = bytes.strip_prefix(magic).ok_or(E_BESCHAEDIGT)?;
    let nl = rest.iter().take(4096).position(|&c| c == b'\n').ok_or(E_BESCHAEDIGT)?;
    Ok((&rest[..nl], &rest[nl + 1..]))
}

pub fn kopf_lesen(bytes: &[u8]) -> Result<Kopf, String> {
    let (k, _) = teilen(bytes, MAGIC)?;
    serde_json::from_slice(k).map_err(|_| E_BESCHAEDIGT.to_string())
}

pub fn abzug_erstellen(
    filial_id: &str,
    filial_name: &str,
    seq: u64,
    erstellt: &str,
    app_version: &str,
    db: &[u8],
    ds: &Datenschluessel,
) -> Result<Vec<u8>, String> {
    let manifest = Manifest {
        format: FORMAT,
        filial_id: filial_id.to_string(),
        filial_name: filial_name.to_string(),
        seq,
        erstellt: erstellt.to_string(),
        app_version: app_version.to_string(),
        db_sha256: sha256_hex(db),
        db_groesse: db.len() as u64,
    };
    let mj = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    let mut klar = (mj.len() as u32).to_be_bytes().to_vec();
    klar.extend_from_slice(&mj);
    klar.extend_from_slice(&packen(db));
    let nonce = neue_nonce();
    let kopf = Kopf {
        format: FORMAT,
        filial_id: filial_id.to_string(),
        key_id: ds.key_id.clone(),
        seq,
        erstellt: erstellt.to_string(),
        nonce: B64.encode(nonce),
    };
    let kj = serde_json::to_vec(&kopf).map_err(|e| e.to_string())?;
    let mut aad = MAGIC.to_vec();
    aad.extend_from_slice(&kj);
    let ct = ds.cipher().encrypt((&nonce).into(), Payload { msg: &klar, aad: &aad }).map_err(|_| E_BESCHAEDIGT.to_string())?;
    let mut out = aad;
    out.push(b'\n');
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Öffnet und prüft einen Abzug vollständig: Kopf, Authentizität, Manifest = Kopf, Prüfsumme, SQLite-Kopf.
pub fn abzug_oeffnen(bytes: &[u8], filial_id: &str, ds: &Datenschluessel) -> Result<(Manifest, Vec<u8>), String> {
    let (kj, ct) = teilen(bytes, MAGIC)?;
    let kopf: Kopf = serde_json::from_slice(kj).map_err(|_| E_BESCHAEDIGT.to_string())?;
    if kopf.format > FORMAT { return Err(E_FORMAT.into()); }
    if kopf.filial_id != filial_id { return Err(E_FREMD.into()); }
    if kopf.key_id != ds.key_id { return Err(E_SCHLUESSEL.into()); }
    let nonce: [u8; 12] = B64.decode(&kopf.nonce).ok().and_then(|v| v.try_into().ok()).ok_or(E_BESCHAEDIGT)?;
    let mut aad = MAGIC.to_vec();
    aad.extend_from_slice(kj);
    let klar = ds.cipher().decrypt((&nonce).into(), Payload { msg: ct, aad: &aad }).map_err(|_| E_BESCHAEDIGT.to_string())?;
    if klar.len() < 4 { return Err(E_BESCHAEDIGT.into()); }
    let ml = u32::from_be_bytes(klar[..4].try_into().unwrap()) as usize;
    if klar.len() < 4 + ml { return Err(E_BESCHAEDIGT.into()); }
    let m: Manifest = serde_json::from_slice(&klar[4..4 + ml]).map_err(|_| E_BESCHAEDIGT.to_string())?;
    if m.filial_id != kopf.filial_id || m.seq != kopf.seq || m.format > FORMAT { return Err(E_BESCHAEDIGT.into()); }
    let db = entpacken(&klar[4 + ml..], m.db_groesse.min(4 * 1024 * 1024 * 1024))?;
    if db.len() as u64 != m.db_groesse || sha256_hex(&db) != m.db_sha256 || !db.starts_with(b"SQLite format 3\0") {
        return Err(E_BESCHAEDIGT.into());
    }
    Ok((m, db))
}

// ── Fotos ────────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FotoKopf {
    format: u32,
    filial_id: String,
    key_id: String,
    rel: String,
    nonce: String,
}

/// Medien-relativer Pfad `<scope>/<hh>/<hash>.<ext>` — streng (keine Pfadbestandteile außer diesen).
pub fn foto_rel_pfad(scope: &str, hash: &str, ext: &str) -> Option<String> {
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !ok(scope) || hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) || !ok(ext) { return None; }
    Some(format!("{scope}/{}/{hash}.{ext}", &hash[..2]))
}

pub fn foto_datei(filial_dir: &Path, rel: &str) -> PathBuf {
    let mut p = filial_dir.join(FOTO_DIR);
    for teil in rel.split('/') { p.push(teil); }
    p.set_file_name(format!("{}.enc", p.file_name().and_then(|n| n.to_str()).unwrap_or("")));
    p
}

pub fn foto_verschluesseln(filial_id: &str, rel: &str, bytes: &[u8], ds: &Datenschluessel) -> Result<Vec<u8>, String> {
    let nonce = neue_nonce();
    let k = FotoKopf { format: FORMAT, filial_id: filial_id.into(), key_id: ds.key_id.clone(), rel: rel.into(), nonce: B64.encode(nonce) };
    let kj = serde_json::to_vec(&k).map_err(|e| e.to_string())?;
    let mut aad = FOTO_MAGIC.to_vec();
    aad.extend_from_slice(&kj);
    let ct = ds.cipher().encrypt((&nonce).into(), Payload { msg: bytes, aad: &aad }).map_err(|_| E_BESCHAEDIGT.to_string())?;
    let mut out = aad;
    out.push(b'\n');
    out.extend_from_slice(&ct);
    Ok(out)
}

pub fn foto_key_id(bytes: &[u8]) -> Option<String> {
    let (kj, _) = teilen(bytes, FOTO_MAGIC).ok()?;
    serde_json::from_slice::<FotoKopf>(kj).ok().map(|k| k.key_id)
}

pub fn foto_entschluesseln(bytes: &[u8], filial_id: &str, rel: &str, ds: &Datenschluessel) -> Result<Vec<u8>, String> {
    let (kj, ct) = teilen(bytes, FOTO_MAGIC)?;
    let k: FotoKopf = serde_json::from_slice(kj).map_err(|_| E_BESCHAEDIGT.to_string())?;
    if k.filial_id != filial_id || k.rel != rel { return Err(E_FREMD.into()); }
    if k.key_id != ds.key_id { return Err(E_SCHLUESSEL.into()); }
    let nonce: [u8; 12] = B64.decode(&k.nonce).ok().and_then(|v| v.try_into().ok()).ok_or(E_BESCHAEDIGT)?;
    let mut aad = FOTO_MAGIC.to_vec();
    aad.extend_from_slice(kj);
    ds.cipher().decrypt((&nonce).into(), Payload { msg: ct, aad: &aad }).map_err(|_| E_BESCHAEDIGT.to_string())
}

// ── DPAPI (§8.2, §9.2): an das Windows-Konto gebunden ─────────────────────────

const DPAPI_ENTROPIE: &[u8] = b"lataif-filialabzug/1";

#[cfg(windows)]
pub fn dpapi_schuetzen(klar: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Security::Cryptography::{CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};
    let inp = CRYPT_INTEGER_BLOB { cbData: klar.len() as u32, pbData: klar.as_ptr() as *mut u8 };
    let ent = CRYPT_INTEGER_BLOB { cbData: DPAPI_ENTROPIE.len() as u32, pbData: DPAPI_ENTROPIE.as_ptr() as *mut u8 };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // SAFETY: Eingabepuffer leben über den Aufruf hinaus; die Ausgabe gibt LocalFree frei.
    unsafe {
        CryptProtectData(&inp, windows::core::PCWSTR::null(), Some(&ent), None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            .map_err(|e| format!("FILIALABZUG_DPAPI: {e}"))?;
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = windows::Win32::Foundation::LocalFree(Some(windows::Win32::Foundation::HLOCAL(out.pbData as _)));
        Ok(v)
    }
}

#[cfg(windows)]
pub fn dpapi_oeffnen(geschuetzt: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Security::Cryptography::{CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};
    let inp = CRYPT_INTEGER_BLOB { cbData: geschuetzt.len() as u32, pbData: geschuetzt.as_ptr() as *mut u8 };
    let ent = CRYPT_INTEGER_BLOB { cbData: DPAPI_ENTROPIE.len() as u32, pbData: DPAPI_ENTROPIE.as_ptr() as *mut u8 };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // SAFETY: wie oben.
    unsafe {
        CryptUnprotectData(&inp, None, Some(&ent), None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            .map_err(|_| "FILIALABZUG_DPAPI_ANDERES_KONTO".to_string())?;
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = windows::Win32::Foundation::LocalFree(Some(windows::Win32::Foundation::HLOCAL(out.pbData as _)));
        Ok(v)
    }
}

#[cfg(not(windows))]
pub fn dpapi_schuetzen(_klar: &[u8]) -> Result<Vec<u8>, String> {
    Err("FILIALABZUG_DPAPI_NUR_WINDOWS".into())
}

#[cfg(not(windows))]
pub fn dpapi_oeffnen(_g: &[u8]) -> Result<Vec<u8>, String> {
    Err("FILIALABZUG_DPAPI_NUR_WINDOWS".into())
}

// ── Dateien ──────────────────────────────────────────────────────────────────

/// Schreibt atomar: eindeutige Temp-Datei im selben Ordner, prüfen, umbenennen. Nie halb sichtbar.
pub fn atomar_schreiben(ziel: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = ziel.parent().ok_or("kein Ordner")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(".{}.tmp-{}", ziel.file_name().and_then(|n| n.to_str()).unwrap_or("x"), uuid::Uuid::new_v4().simple()));
    {
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    if std::fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0) != bytes.len() as u64 {
        let _ = std::fs::remove_file(&tmp);
        return Err("FILIALABZUG_SCHREIBEN_UNVOLLSTAENDIG".into());
    }
    std::fs::rename(&tmp, ziel).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })
}

/// Abzüge genau dieser Filiale im Ordner, neueste zuerst.
pub fn abzuege_auflisten(dir: &Path, filial_id: &str) -> Vec<(u64, PathBuf)> {
    let mut v: Vec<(u64, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            seq_aus_dateiname(&n, filial_id).map(|s| (s, e.path()))
        })
        .collect();
    v.sort_by(|a, b| b.0.cmp(&a.0));
    v
}

/// Aufräumen (§2, §9.4): nur eigene Abzüge; die `BEHALTEN` neuesten mit dem aktuellen Schlüssel bleiben, ältere
/// und solche eines abgelösten Schlüssels gehen; liegengebliebene eigene Temp-Dateien älter als 1 h ebenso.
pub fn aufraeumen(dir: &Path, filial_id: &str, aktueller_key: &str) -> usize {
    let mut weg = 0;
    let mut behalten = 0;
    for (_, p) in abzuege_auflisten(dir, filial_id) {
        let key_ok = std::fs::File::open(&p)
            .ok()
            .and_then(|mut f| { let mut b = vec![0u8; 4096]; let n = f.read(&mut b).ok()?; b.truncate(n); kopf_lesen_teil(&b) })
            .map(|k| k.key_id == aktueller_key)
            .unwrap_or(false);
        if key_ok && behalten < BEHALTEN { behalten += 1; continue; }
        if std::fs::remove_file(&p).is_ok() { weg += 1; }
    }
    let alt = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let n = e.file_name().to_string_lossy().to_string();
        if n.starts_with(&format!(".abzug-{filial_id}-")) && n.contains(".tmp-")
            && e.metadata().and_then(|m| m.modified()).map(|t| t < alt).unwrap_or(false)
            && std::fs::remove_file(e.path()).is_ok() { weg += 1; }
    }
    weg
}

/// Kopf aus dem Dateianfang (die ersten 4 KiB genügen).
pub fn kopf_lesen_teil(anfang: &[u8]) -> Option<Kopf> {
    let rest = anfang.strip_prefix(MAGIC)?;
    let nl = rest.iter().position(|&c| c == b'\n')?;
    serde_json::from_slice(&rest[..nl]).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const F: &str = "6f1d2c3b-4a59-4e8f-9d7c-1b2a3c4d5e6f";
    fn db(n: usize) -> Vec<u8> {
        let mut v = b"SQLite format 3\0".to_vec();
        v.extend((0..n).map(|i| (i % 251) as u8));
        v
    }

    #[test]
    fn abzug_rundreise_und_manifest() {
        let ds = Datenschluessel::neu();
        let d = db(100_000);
        let a = abzug_erstellen(F, "Yateem Center", 7, "2026-12-13T10:00:00Z", "0.8.134", &d, &ds).unwrap();
        let (m, d2) = abzug_oeffnen(&a, F, &ds).unwrap();
        assert_eq!(d2, d);
        assert_eq!((m.seq, m.filial_name.as_str(), m.db_groesse), (7, "Yateem Center", d.len() as u64));
        assert_eq!(kopf_lesen(&a).unwrap().seq, 7);
        assert!(!a.windows(13).any(|w| w == b"Yateem Center"), "Name nur im Geheimtext");
    }

    #[test]
    fn manipulation_fremde_filiale_falscher_schluessel() {
        let ds = Datenschluessel::neu();
        let a = abzug_erstellen(F, "X", 1, "t", "v", &db(1000), &ds).unwrap();
        let mut b = a.clone();
        let l = b.len();
        b[l - 5] ^= 1;
        assert_eq!(abzug_oeffnen(&b, F, &ds).unwrap_err(), E_BESCHAEDIGT);
        // Kopf verändert (Folgenummer hochgesetzt) → AAD passt nicht
        let s = String::from_utf8_lossy(&a).replacen("\"seq\":1", "\"seq\":9", 1).into_bytes();
        let s2: Vec<u8> = [&s[..], &a[s.len().min(a.len())..]].concat();
        assert!(abzug_oeffnen(&s2, F, &ds).is_err());
        assert_eq!(abzug_oeffnen(&a, "00000000-0000-4000-8000-000000000000", &ds).unwrap_err(), E_FREMD);
        assert_eq!(abzug_oeffnen(&a, F, &Datenschluessel::neu()).unwrap_err(), E_SCHLUESSEL);
        assert_eq!(abzug_oeffnen(&a[..a.len() / 2], F, &ds).unwrap_err(), E_BESCHAEDIGT);
    }

    #[test]
    fn passwortwechsel_behaelt_datenschluessel_und_fotos() {
        let ds = Datenschluessel::neu();
        let foto = foto_verschluesseln(F, "t/ab/x.jpg", b"JPEGDATA", &ds).unwrap();
        let alt = schluessel_verpacken(F, &ds, "erstes-passwort").unwrap();
        let neu = schluessel_verpacken(F, &ds, "zweites-passwort").unwrap();
        assert_eq!(schluessel_entpacken(&alt, "falsch-falsch").unwrap_err(), E_PASSWORT);
        let ds2 = schluessel_entpacken(&neu, "zweites-passwort").unwrap();
        assert_eq!(ds2.key_id, ds.key_id);
        assert_eq!(foto_entschluesseln(&foto, F, "t/ab/x.jpg", &ds2).unwrap(), b"JPEGDATA");
        assert_eq!(foto_entschluesseln(&foto, F, "t/ab/y.jpg", &ds2).unwrap_err(), E_FREMD);
        assert!(schluessel_verpacken(F, &ds, "kurz").is_err());
        // Schlüssel erneuern: alte Fotos sind mit dem neuen Datenschlüssel nicht lesbar
        assert_eq!(foto_entschluesseln(&foto, F, "t/ab/x.jpg", &Datenschluessel::neu()).unwrap_err(), E_SCHLUESSEL);
        assert_eq!(Datenschluessel::aus_bytes(&ds.als_bytes()).unwrap().key_id, ds.key_id);
        #[cfg(windows)]
        {
            let g = dpapi_schuetzen(&ds.als_bytes()).unwrap();
            assert!(!g.windows(4).any(|w| w == &ds.key[..4]) || g.len() > 64);
            assert_eq!(Datenschluessel::aus_bytes(&dpapi_oeffnen(&g).unwrap()).unwrap().key, ds.key);
        }
    }

    #[test]
    fn dateinamen_und_aufraeumen() {
        assert_eq!(seq_aus_dateiname(&abzug_dateiname(F, 42), F), Some(42));
        assert_eq!(seq_aus_dateiname(&abzug_dateiname(F, 42), "andere"), None);
        assert!(gueltige_filial_id(F) && !gueltige_filial_id("../x"));
        assert_eq!(foto_rel_pfad("tenant-1", &"a".repeat(64), "jpg").unwrap(), format!("tenant-1/aa/{}.jpg", "a".repeat(64)));
        assert!(foto_rel_pfad("../x", &"a".repeat(64), "jpg").is_none());
        let dir = std::env::temp_dir().join(format!("filialabzug-test-{}", uuid::Uuid::new_v4()));
        let ds = Datenschluessel::neu();
        let alt = Datenschluessel::neu();
        for s in 1..=5u64 {
            atomar_schreiben(&dir.join(abzug_dateiname(F, s)), &abzug_erstellen(F, "X", s, "t", "v", &db(10), &ds).unwrap()).unwrap();
        }
        atomar_schreiben(&dir.join(abzug_dateiname(F, 6)), &abzug_erstellen(F, "X", 6, "t", "v", &db(10), &alt).unwrap()).unwrap();
        let fremd = "11111111-2222-4333-8444-555555555555";
        atomar_schreiben(&dir.join(abzug_dateiname(fremd, 1)), b"fremd").unwrap();
        assert_eq!(aufraeumen(&dir, F, &ds.key_id), 3);
        let rest: Vec<u64> = abzuege_auflisten(&dir, F).into_iter().map(|x| x.0).collect();
        assert_eq!(rest, vec![5, 4, 3]);
        assert!(dir.join(abzug_dateiname(fremd, 1)).exists(), "fremde Dateien bleiben");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
