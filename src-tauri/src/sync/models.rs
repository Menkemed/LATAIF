use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
}

#[derive(Serialize)]
pub struct LoginResponse {
    pub token: String,
    pub user_id: String,
    pub tenant_id: String,
    pub branch_id: String,
    pub role: String,
    pub user_name: String,
    pub branch_name: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct SyncChange {
    pub id: i64,
    pub table_name: String,
    pub record_id: String,
    pub branch_id: String,
    pub action: String,
    pub data: String,
    pub created_at: String,
    /// B2-I2 — die dauerhafte Kennung der Änderung (`sync_changelog.operation_id`, I1). Fehlt bei historischen Zeilen;
    /// dann wird der Schlüssel gar nicht gesendet und der Empfänger fällt auf B2.1a zurück.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_id: Option<String>,
    /// B2-G2 — die Vorgangsgruppe (Primary: äußerste Transaktion). Fehlt bei historischen Zeilen (Einzelgruppe).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_size: Option<i64>,
    /// B2-G1 §11.6 — Prüfsumme der Gruppe (Größe > 1); der Empfänger prüft sie vor dem Anwenden.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_checksum: Option<String>,
}

#[derive(Deserialize)]
pub struct SyncPushRequest {
    pub changes: Vec<SyncPushChange>,
}

/// MOBILE-04B2A8-I1 — the authenticated mobile upload ingress DTO. Carries ONLY the client-controllable
/// payload: a stable client-generated `upload_event_id`, the protocol version, the collection mode, the
/// product metadata object, and the raw image bytes (base64). It carries NO tenant/branch/user — those
/// come exclusively from the verified JWT (`Claims`), never from this body. Any `tenant_id`/`branch_id`
/// a client puts inside `metadata` is inert: `accept_upload` scopes by the trusted context only.
#[derive(Deserialize)]
pub struct MobileUploadImageDto {
    /// Declared MIME — advisory only; `accept_upload` re-derives the real format from the decoded bytes
    /// (decode-integrity), so a lying MIME cannot smuggle a foreign format past validation.
    pub mime: String,
    /// Base64 (standard alphabet) of the raw image bytes. No filename, no path — never trusted.
    pub data_base64: String,
}

#[derive(Deserialize)]
pub struct MobileUploadIngressRequest {
    pub protocol_version: i64,
    pub upload_event_id: String,
    #[serde(default)]
    pub entity_id: String,
    pub mode: String,
    /// Product metadata as a JSON object (must be an object; re-serialized canonically server-side).
    pub metadata: serde_json::Value,
    pub images: Vec<MobileUploadImageDto>,
}

#[derive(Deserialize)]
pub struct SyncPushChange {
    pub table_name: String,
    pub record_id: String,
    pub action: String,
    pub data: String,
    /// B2-I1 — die dauerhafte Kennung der Änderung (Zufalls-UUID, beim Mitschreiben am Primary erzeugt). Fehlt bei
    /// historischen Einträgen — für sie wird nichts erfunden. Abgelegt in `sync_changelog.operation_id`.
    #[serde(default)]
    pub change_id: Option<String>,
    /// B2-G2 — Vorgangsgruppe: Kennung (UUID), Position 1..n und Größe n. Alle drei oder keines; nur mit `change_id`.
    /// Eine Gruppe über mehrere Transportteile wartet im Staging, bis sie vollständig ist (§8.5).
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub group_seq: Option<i64>,
    #[serde(default)]
    pub group_size: Option<i64>,
    /// B2-G1 §11.6 — SHA-256 der kanonischen Gruppe (Pflicht bei Größe > 1; `routes.rs` `group_checksum`).
    #[serde(default)]
    pub group_checksum: Option<String>,
}

#[derive(Serialize)]
pub struct SyncPullResponse {
    pub changes: Vec<SyncChange>,
    pub last_sync_id: i64,
    /// SYNC-SAFETY-A1 — who answered. The client stores its progress against this name and
    /// applies nothing when the answer comes from a different installation than the one the
    /// cursor belongs to. It rides on the authenticated pull, so no new route and no
    /// unauthenticated surface exists; it is a one-way digest, never the install id.
    #[serde(default)]
    pub server_fingerprint: String,
    /// SYNC-SAFETY-A1 — die hoechste Id, die der Aenderungslog dieses Servers ueberhaupt hat.
    ///
    /// `last_sync_id` ist nur das Ende des betrachteten Fensters und faellt bei leerem Fenster auf
    /// `since` zurueck — daran laesst sich nicht erkennen, ob der Server HINTER dem Stand des
    /// Clients liegt (etwa nach einem halben Restore seiner Server-DB). Diese Zahl kann es.
    #[serde(default)]
    pub log_head: i64,
    /// B2-G2 — Gruppen, die länger als 24 h unvollständig im Staging stehen (`GROUP_STALLED`). 0 wird nicht gesendet.
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub stalled_groups: i64,
}

fn is_zero_i64(v: &i64) -> bool { *v == 0 }

#[derive(Serialize, Deserialize, Clone)]
pub struct Claims {
    pub sub: String,
    pub tenant_id: String,
    pub branch_id: String,
    pub role: String,
    pub exp: usize,
}
