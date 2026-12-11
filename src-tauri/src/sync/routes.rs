use axum::{
    extract::{DefaultBodyLimit, Extension, Path, Query, State},
    http::{HeaderMap, StatusCode},
    middleware,
    routing::{get, post},
    Json, Router,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::sync::Arc;

use super::{auth, models::*, AppState};

/// v0.8.49 — DER AUSLIEFERUNGSVERTRAG: was dieser Server ausliefert, darf ein Browser nicht
/// auf eigene Faust wiederverwenden — es sei denn, die Route sagt ausdruecklich etwas anderes.
///
/// Real passiert: nach dem Update auf v0.8.48 zeigte ein Handy weiterhin die ALTE Mobilseite,
/// mit den alten Feldern und ohne den frischen Read. Die Seite kam aus dem Cache des Browsers,
/// weil die Antwort keine einzige Cache-Anweisung trug — kein `Cache-Control`, kein `ETag`,
/// kein `Last-Modified`. Dasselbe gilt fuer die JSON-Antworten: derselbe Artikel unter
/// derselben Adresse konnte aus dem Cache beantwortet werden, und der Bildschirm zeigte einen
/// Stand, den es nicht mehr gab.
///
/// Deshalb: alles ohne eigene Angabe wird `no-store`. `entry(..).or_insert(..)` setzt den Wert
/// NUR, wenn die Route keinen gesetzt hat — die Medien-Route bleibt damit unberuehrt: ihre
/// Bytes sind inhaltsadressiert (der Schluessel enthaelt den Hash) und duerfen dauerhaft
/// gecacht werden. Sie ist die einzige Ausnahme, und sie bleibt eine.
pub async fn no_store_if_absent(
    req: axum::extract::Request,
    next: middleware::Next,
) -> axum::response::Response {
    let mut res = next.run(req).await;
    res.headers_mut()
        .entry(axum::http::header::CACHE_CONTROL)
        .or_insert(axum::http::HeaderValue::from_static("no-store"));
    res
}
/// M6-B3A3 §3 — the production limit on a raw `/sync/push` body. 50 MB covers the largest legit
/// batch (pushChanges LIMITs 100 changes; a mobile photo at 1600px @ 0.85 is ~0.5 MB base64). It is
/// the value production always uses; only the test router substitutes a small limit to prove the
/// exact boundary without a 50 MB allocation.
pub const MAX_SYNC_PUSH_BODY_BYTES: usize = 50 * 1024 * 1024;

pub fn api_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let protected = Router::new()
        .route("/sync/push", post(sync_push))
        .route("/sync/pull", get(sync_pull))
        .route("/me", get(get_me))
        .route("/products/by-sku/{sku}", get(product_by_sku))
        // MOBILE-I1 — the second way to find an item. `by-id` exists so a hit picked from the search
        // list, or a detail view reopened after a stock check, reloads through the SAME product JSON
        // the scanner renders (§32) instead of a second, thinner shape.
        .route("/products/by-id/{id}", get(product_by_id))
        .route("/products/search", get(products_search))
        // MOBILE-I1 — gallery bytes. Since the v0.8.37 media migration `products.images` is `[]` for
        // every product, so a photo can only be reached through the media store; without this route
        // the scan result and the search list have no picture at all.
        .route("/media", get(media_blob))
        // MOBILE-I1 — stock checking. Same core, same table as the desktop Tauri command.
        .route("/stock-checks", post(stock_check_create).get(stock_check_list))
        // MOBILE-I1C — server-side AI identify. The phone sends image BYTES; the key is read here
        // and never travels. Same JWT layer and body limit as every other /api route.
        .route("/ai/identify", post(ai_identify_route))
        // POST-PARITY R7B PP-3 — ja/nein: kann dieser Primary KI-Erkennen? Ein Client fragt es VOR
        // dem Klick. Der Schlüssel wird gelesen und verworfen, nie zurückgegeben.
        .route("/ai/status", get(ai_status_route))
        // MOBILE-04B2A8-I1 — authenticated mobile upload ingress. Separate route; `/sync/push` above is
        // untouched. Same JWT auth layer + the same 50 MB body limit (build_api_router) as every /api route.
        .route("/mobile/upload", post(mobile_upload_ingress))
        // MOBILE-GALLERY-CONFLICT — READ ONLY: Zustand und Fehlercode EINES eigenen Auftrags, damit das
        // Telefon einen echten Konflikt (BASELINE_CHANGED) von „noch nicht angewandt" unterscheiden kann.
        .route("/mobile/upload/{id}", get(mobile_upload_status))
        // CENTRAL-C3C — die neutrale Zwischenablage. Sie nimmt Bytes und gibt eine Kennung zurueck,
        // sonst nichts: keine Geschaeftstabelle, kein Produkt, kein Pfad vom Aufrufer. Sie ist
        // ausdruecklich NICHT `/mobile/upload`: die ist ein Produkt-Eingang und wuerde einen zweiten
        // Weg oeffnen, auf dem ein Produkt an `runRemoteCommand` vorbei entsteht.
        .route("/staging/media", post(staging_media_put))
        // MEDIA-DOCUMENTS §3/§9 — der Rohweg EINES Dokuments von PC2. Die Bytes reisen als Rumpf,
        // nicht als Base64 in JSON: ein 25-MiB-PDF waere als JSON-Zeichenkette ein Drittel groesser
        // und laege doppelt im Speicher. Und er traegt seine EIGENE Koerpergrenze (`DOCUMENT_MAX_BYTES`)
        // INNERHALB der 50-MiB-Grenze aller /api-Routen: axum weist einen groesseren Rumpf mit 413 ab,
        // BEVOR der Handler laeuft — hier gibt es die Grenze also wirklich vor der Materialisierung.
        .route(
            "/documents/raw",
            post(document_raw_put).layer(DefaultBodyLimit::max(
                crate::media::storage::DOCUMENT_MAX_BYTES as usize,
            )),
        )
        // CENTRAL-C1 — der EINZIGE Weg fuer einen Auftrag von einem anderen Rechner. Feste
        // Namensliste, keine SQL-Uebergabe, kein generisches Ausfuehren; hinter derselben Anmeldung.
        .route("/command", post(command_execute))
        // Nur fragen, was aus einer Kennung wurde: fuehrt nichts aus, sieht nur die eigenen Vorgaenge.
        .route("/command/status", post(command_status))
        // WARTUNGSMODUS — reine Schreibrouten (Sync-Push, Inventur-Check, Handy-Upload, Ablage, Dokument)
        // werden waehrend einer Owner-Wartung mit 503 abgewiesen. Innen liegend: die Anmeldung laeuft zuerst.
        .route_layer(middleware::from_fn(crate::maintenance::gate))
        .route_layer(middleware::from_fn_with_state(state, auth::auth_middleware));

    Router::new()
        .route("/auth/login", post(login))
        // M6-B2A1 — `/auth/register` ENTFERNT.
        //
        // Sie war oeffentlich und UNAUTHENTIFIZIERT und legte tenant + branch + user an —
        // jeder im LAN konnte auf Port 3001 einen Tenant erzeugen. Ein Initial-Setup-Pfad
        // ist sie nie gewesen: `init_database` seedet tenant-1/branch-main/user-owner auf
        // jeder frischen DB, und im gesamten Repo gibt es **keinen einzigen Aufrufer**
        // (weder Frontend noch mobile_page). Eine tote, weit offene Write-Route zu gaten
        // waere schlechter, als sie zu entfernen: hier gibt es nichts zu erlauben.
        .route("/health", get(health))
        .merge(protected)
}

/// M6-B3A3 §3 — the SAME /api router production runs, with the raw-body limit applied, parametrized
/// by `body_limit`. The layer order is fixed here (body limit OUTSIDE the routes, so it runs before
/// the auth route_layer and the handler) and is identical for production and tests — only the limit
/// value differs. Production calls it with `MAX_SYNC_PUSH_BODY_BYTES`; the runtime integration test
/// calls it with a tiny limit to hit the exact boundary cheaply. `DefaultBodyLimit` returns 413
/// BEFORE the handler runs, so an oversized body never reaches the dup scan, a changelog write, a
/// quarantine write or an activity mark.
pub fn build_api_router(state: Arc<AppState>, body_limit: usize) -> Router<Arc<AppState>> {
    api_routes(state).layer(DefaultBodyLimit::max(body_limit))
}

// ── CENTRAL-C1 — ein Auftrag von einem anderen Rechner ────────────────────
//
// Der einzige Weg, auf dem ein Client eine Geschäftsoperation auslösen kann. Absichtlich KEIN
// allgemeiner „führe aus"-Endpunkt: der Aufrufer nennt einen Namen aus einer festen Liste, und
// die Nutzlast ist Daten. Es gibt keinen Parameter, in dem SQL, ein Funktionsname oder ein Pfad
// stehen könnte. Die Anmeldung liegt davor (dieselbe `auth_middleware` wie bei jeder /api-Route).
//
// Ausgeführt wird nichts hier: der Auftrag geht an den Primary-Renderer, der die
// Geschäftsdatenbank hält, und dessen Antwort wird zu dieser HTTP-Antwort. Die Zustände
// „Renderer nicht bereit", „neu geladen", „wird beendet" und „Zeitgrenze" sind unterschiedliche
// Codes, weil sie unterschiedliche Handlungen bedeuten.

// ── CENTRAL-C3C — Bytes ablegen, mehr nicht ───────────────────────────────
//
// Der einzige Grund, warum es diese Route gibt: ein Auftrag ist eine Nachricht, kein Bildstapel.
// Ein Produkt von einem zweiten Rechner braucht seine Fotos VOR dem Auftrag an einem Ort, den der
// Primary lesen kann — und dieser Ort darf nichts entscheiden.
//
// Was hier NICHT passiert, ist der Punkt: keine Zeile in der Geschaeftsdatenbank, kein Inbox-Job,
// kein Produkt, keine SKU. Wer die Bytes spaeter benutzt, ist der Auftrag `products.create`, und
// der laeuft durch dieselbe Maschine wie jeder andere.

#[derive(serde::Deserialize)]
struct StagingMediaRequest {
    /// Was der Aufrufer BEHAUPTET. Entschieden wird nach den Magic Bytes; stimmen die beiden nicht
    /// ueberein, ist das eine Ablehnung und keine Korrektur.
    mime: String,
    #[serde(rename = "dataBase64")]
    data_base64: String,
}

/// MEDIA-DOCUMENTS §3 — ein Dokument von PC2 in den Speicher des Primary legen.
///
/// Nur ablegen: es entsteht KEINE Geschaeftszeile und keine Verknuepfung. Zurueck kommt die
/// Beschreibung der Datei (Inhalt-Hash und Groesse); den Rest entscheidet der benannte Befehl
/// `documents.upload`, der den Hash nennt. Eine abgelegte, nie verknuepfte Datei bleibt
/// unerreichbar und wird von der Medien-Aufraeumung eingesammelt — wie jede andere auch.
async fn document_raw_put(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), StatusCode> {
    if !state.primary_state.may_write_sync() {
        return Err(StatusCode::FORBIDDEN);
    }
    if claims.role.trim().is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    // Dieser Weg traegt GENAU einen Vertrag. Ueber die Bytes entscheiden am Ende die fuehrenden
    // Bytes (`publish_original`), aber wer etwas anderes ANKUENDIGT, hat sich in der Tuer geirrt und
    // bekommt das gesagt — nicht erst nach 25 MiB Uebertragung eine Absage ueber den Inhalt.
    if !is_pdf_content_type(&headers) {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    // Der Mandant kommt AUSSCHLIESSLICH aus dem geprueften Ausweis; der Aufrufer hat kein Feld dafuer.
    let expected = headers
        .get(crate::media::raw_transport::H_SHA256)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let root = state.data_root.media_root();
    match crate::media::storage::publish_original(
        &root,
        &claims.tenant_id,
        &body,
        "pdf",
        expected.as_deref(),
    ) {
        Ok(p) => Ok((
            StatusCode::CREATED,
            Json(serde_json::json!({
                "hash": p.hash,
                "byteSize": p.byte_size,
                "extension": "pdf",
                "reused": p.reused,
            })),
        )),
        Err(e) => Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "error": e.code() })),
        )),
    }
}

async fn staging_media_put(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), StatusCode> {
    // Dieselben Riegel wie am mobilen Eingang: nur ein schreibfaehiger Primary nimmt ueberhaupt
    // etwas an, und eine Anmeldung ohne Rolle ist keine.
    if !state.primary_state.may_write_sync() {
        return Err(StatusCode::FORBIDDEN);
    }
    if claims.role.trim().is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    if !is_json_content_type(&headers) {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let raw = std::str::from_utf8(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let req: StagingMediaRequest = serde_json::from_str(raw).map_err(|_| StatusCode::BAD_REQUEST)?;
    let bytes = {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD
            .decode(req.data_base64.trim())
            .map_err(|_| StatusCode::BAD_REQUEST)?
    };
    let root = state.data_root.command_staging_root();
    // Der Eigentuemer kommt AUSSCHLIESSLICH aus dem geprueften Token. Der Rumpf hat kein Feld
    // dafuer — und selbst wenn jemand eines mitschickte, wird es nie gelesen: `StagingMediaRequest`
    // kennt genau zwei Felder, und serde verwirft den Rest.
    let owner = super::media_staging::owner_key(&claims.tenant_id, &claims.branch_id, &claims.sub);
    match super::media_staging::stage_image(&root, &owner, &req.mime, &bytes) {
        Ok(blob) => Ok((
            StatusCode::CREATED,
            Json(serde_json::json!({
                // Die Kennung ist der Hash des Inhalts — vom Server berechnet. Der Aufrufer hat
                // nirgends ein Feld, in dem er ein Ziel nennen koennte.
                "stagingId": blob.staging_id,
                "mime": blob.mime,
                "bytes": blob.bytes,
                "width": blob.width,
                "height": blob.height,
            })),
        )),
        Err(code) => Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "state": "rejected", "code": code })),
        )),
    }
}

#[derive(serde::Deserialize)]
struct CommandRequest {
    op: String,
    /// Die logische Kennung DIESES Speicherversuchs, vom Client vergeben. Eine Wiederholung
    /// benutzt dieselbe; nur so kann ein spaeterer durabler Nachweis zwei Anfragen als eine
    /// Absicht erkennen. Sie benennt, sie entscheidet nichts.
    #[serde(rename = "commandId")]
    command_id: String,
    #[serde(default)]
    payload: serde_json::Value,
}

async fn command_execute(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Json(req): Json<CommandRequest>,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let bridge = match crate::bridge::global() {
        Some(b) => b,
        // Kein Fenster, keine Geschäftsmaschine — das ist kein Fehler des Clients.
        None => {
            return error_response(crate::bridge::BridgeError::NotReady);
        }
    };

    // Die Zulassungsliste wird HIER schon geprüft, damit ein unbekannter Name nicht einmal in die
    // Warteschlange gerät; `submit` prüft sie ein zweites Mal (der Renderer ein drittes Mal).
    if !crate::bridge::REMOTE_OPS.contains(&req.op.as_str()) {
        return error_response(crate::bridge::BridgeError::OpNotAllowed);
    }

    // WARTUNGSMODUS — ein verändernder Auftrag erreicht den Renderer gar nicht erst (503, nicht ausgeführt).
    // Lesen und die Probe bleiben erlaubt. Der Renderer prüft dasselbe ein zweites Mal.
    if crate::maintenance::is_active() && crate::maintenance::op_is_mutation(&req.op) {
        return crate::maintenance::refusal();
    }

    // Wer fragt, gehört in die Nutzlast — nicht, weil der Renderer es glauben soll, sondern damit
    // eine Buchung später zuordenbar ist. Der Client kann diese Felder nicht setzen: sie kommen
    // aus dem geprüften Token, nicht aus dem Rumpf.
    // POST-PARITY R7B PP-12 — die Frist nach dem, was der Auftrag bewegt: normale Aufträge bleiben
    // bei `DEFAULT_TIMEOUT`, nur die Dokumentwege bekommen ihren abgeleiteten Zuschlag — seit dem
    // Review auch nach der Größe der Datenbank, die ihr durables Speichern ganz schreibt. Ist die
    // Datei nicht lesbar, fehlt nur dieser Anteil (0): die Frist wird nie kleiner als vorher.
    let db_bytes = std::fs::metadata(&state.frontend_db_path).map(|m| m.len()).unwrap_or(0);
    let deadline = crate::bridge::timeout_for(&req.op, &req.payload, db_bytes);

    let payload = serde_json::json!({
        "actor": {
            "userId": claims.sub,
            "tenantId": claims.tenant_id,
            "branchId": claims.branch_id,
            "role": claims.role,
        },
        "input": req.payload,
    });

    let identity = crate::bridge::CommandIdentity {
        command_id: req.command_id.clone(),
        tenant_id: claims.tenant_id.clone(),
        branch_id: claims.branch_id.clone(),
        user_id: claims.sub.clone(),
        op: req.op.clone(),
        // Gebunden wird der SEMANTISCHE Rumpf des Clients, nicht die Huelle: der Absender steckt
        // schon in den Feldern darueber und kommt aus dem geprueften Token.
        payload_hash: crate::bridge::payload_fingerprint(&req.payload),
    };

    match bridge
        .submit_as(&identity, &claims.role, payload, deadline)
        .await
    {
        Ok(reply) => {
            let (status, body) = command_reply_parts(reply);
            (status, Json(body)).into_response()
        }
        Err(e) => error_response(e),
    }
}

#[derive(Deserialize)]
struct CommandStatusRequest {
    #[serde(rename = "commandId")]
    command_id: String,
    #[serde(default)]
    payload: serde_json::Value,
}

/// „Clarify now": Was weiss der durable Nachweis ueber diese Kennung? Liest die Geschaeftsdatei und
/// beruehrt die Brueckenmaschine nicht. Eine unlesbare Datei ist keine Aussage ueber den Vorgang.
async fn command_status(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Json(req): Json<CommandStatusRequest>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    match command_status_lookup(
        &state.frontend_db_path,
        &claims.tenant_id,
        &claims.branch_id,
        &claims.sub,
        &req.command_id,
        &crate::bridge::payload_fingerprint(&req.payload),
    ) {
        Some(value) => (StatusCode::OK, Json(serde_json::json!({ "ok": true, "value": value }))).into_response(),
        None => error_response(crate::bridge::BridgeError::NotReady),
    }
}

/// Der Vorgang des angemeldeten Absenders. Eine fremde Kennung ist fuer ihn `absent`, wie eine unbekannte.
pub(crate) fn command_status_lookup(
    db_path: &std::path::Path,
    tenant_id: &str,
    branch_id: &str,
    user_id: &str,
    command_id: &str,
    payload_hash: &str,
) -> Option<serde_json::Value> {
    let conn = super::product_query::open_read_only(db_path)?;
    let row = conn
        .query_row(
            "SELECT payload_hash, status, error_code, error_message FROM remote_command_ledger
              WHERE command_id = ?1 AND tenant_id = ?2 AND branch_id = ?3 AND user_id = ?4",
            rusqlite::params![command_id, tenant_id, branch_id, user_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()
        .ok()?;
    Some(match row {
        None => serde_json::json!({ "state": "absent" }),
        Some((hash, _, _, _)) if hash != payload_hash => serde_json::json!({ "state": "conflict" }),
        Some((_, status, _, _)) if status == "completed" => serde_json::json!({ "state": "completed" }),
        Some((_, _, code, message)) => serde_json::json!({ "state": "rejected", "code": code, "message": message }),
    })
}

/// Die Antwort des Renderers als HTTP-Status + Rumpf.
pub(crate) fn command_reply_parts(reply: crate::bridge::Reply) -> (StatusCode, serde_json::Value) {
    match reply {
        crate::bridge::Reply::Ok { value } => (StatusCode::OK, serde_json::json!({ "ok": true, "value": value })),
        // Ein fachliches Nein ist eine Antwort, kein Serverfehler: 409, damit ein Client es nicht
        // blind wiederholt.
        crate::bridge::Reply::BusinessError { code, message } => (
            StatusCode::CONFLICT,
            serde_json::json!({ "ok": false, "error": code, "message": message }),
        ),
        crate::bridge::Reply::InfrastructureError { code } => (
            StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::json!({ "ok": false, "error": code }),
        ),
        // R7C R3 — derselbe Konflikt wie aus dem Kennungsspeicher der Brücke (`error_response`):
        // 409 MIT `outcome`, damit der Client ihn nicht für ein fachliches Nein hält.
        crate::bridge::Reply::NotExecuted { code, message } => (
            StatusCode::CONFLICT,
            serde_json::json!({ "ok": false, "error": code, "message": message, "outcome": "not_executed" }),
        ),
    }
}

fn error_response(e: crate::bridge::BridgeError) -> axum::response::Response {
    use axum::response::IntoResponse;
    let status = StatusCode::from_u16(e.http_status()).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    // Der Client MUSS wissen, ob er wiederholen darf: "not_executed" ist sicher, "unknown" nicht.
    (
        status,
        Json(serde_json::json!({ "ok": false, "error": e.code(), "outcome": e.outcome().as_str() })),
    )
        .into_response()
}

async fn health() -> &'static str {
    "LATAIF Server OK"
}

async fn login(
    State(state): State<Arc<AppState>>,
    Json(req): Json<LoginRequest>,
) -> Result<Json<LoginResponse>, StatusCode> {
    let db = state.db.lock().await;

    // M6-B2A4 — no login at all until this server has a provisioned owner.
    //
    // Checked SERVER-WIDE and BEFORE any user lookup, deliberately: the answer is a
    // property of the installation, not of an account, so it cannot be used to probe which
    // e-mails exist (§4, no user enumeration). Everything below it keeps returning a flat
    // 401.
    //
    // This is the LAN-facing half of the default-credential defect: `role` comes from
    // `user_branches`, so the shipped `admin@lataif.com`/`admin` used to return an OWNER
    // JWT here — and that JWT is what unlocks `/sync/push`.
    if !super::credentials::owner_credentials_ready(&db) {
        eprintln!(
            "[sync] login refused: {} — this server has no provisioned owner yet",
            super::primary::ERR_OWNER_PROVISIONING_REQUIRED
        );
        return Err(StatusCode::FORBIDDEN);
    }

    let result: Result<(String, String, String, String, String, String, String), _> = db
        .prepare(
            "SELECT u.id, u.tenant_id, u.name, u.password_hash, ub.branch_id, ub.role, b.name
             FROM users u
             JOIN user_branches ub ON ub.user_id = u.id AND ub.is_default = 1
             JOIN branches b ON b.id = ub.branch_id
             WHERE u.email = ?1 AND u.active = 1",
        )
        .and_then(|mut stmt| {
            stmt.query_row(rusqlite::params![req.email], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            })
        });

    let (user_id, tenant_id, user_name, password_hash, branch_id, role, branch_name) =
        result.map_err(|_| StatusCode::UNAUTHORIZED)?;

    // M6-B2A4 — and per user: a provisioned SERVER does not make every account usable.
    // Indistinguishable from a wrong password on purpose — from here on, one flat 401.
    if !super::credentials::state_of(&db, &user_id).may_authenticate() {
        return Err(StatusCode::UNAUTHORIZED);
    }

    if !bcrypt::verify(&req.password, &password_hash).unwrap_or(false) {
        return Err(StatusCode::UNAUTHORIZED);
    }

    let token = auth::create_token(&user_id, &tenant_id, &branch_id, &role, &state.jwt_secret)?;

    Ok(Json(LoginResponse {
        token,
        user_id,
        tenant_id,
        branch_id,
        role,
        user_name,
        branch_name,
    }))
}

// M6-B2A1: `register_tenant` samt Route entfernt — sie war eine unauthentifizierte,
// aufruferlose Write-Flaeche, die tenants/branches/users anlegte und ein Owner-JWT
// ausstellte. `init_database` seedet tenant-1/branch-main/user-owner ohnehin auf jeder
// frischen DB; ein Initial-Setup ueber HTTP wurde nie gebraucht.

async fn get_me(Extension(claims): Extension<Claims>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "user_id": claims.sub,
        "tenant_id": claims.tenant_id,
        "branch_id": claims.branch_id,
        "role": claims.role,
    }))
}

// M6-B1 — Legacy push batch, now ATOMIC.
//
// Before: each change was INSERTed in autocommit inside a bare loop. A failure at
// change N left changes 1..N-1 permanently committed, but the client sees only the
// 5xx and re-pushes the WHOLE batch (`pushChanges` marks `synced=1` only on 2xx)
// → the already-stored rows are inserted a second time. This closes exactly that
// partial-commit/full-retry gap and NOTHING else.
//
// The legacy contract is deliberately unchanged: no CAS, no base_revision, no
// field filtering, no per-change rejection, no protocol-version gate. Every change
// that would have been accepted before is still accepted, and the response body is
// byte-for-byte the same shape. This slice does NOT fix the stale-replay defect.
/// Why a legacy push batch was rejected. Distinct variants so `sync_push` can answer 403 for
/// a forbidden table (a policy decision) and 500 for a real DB failure — collapsing them
/// would tell an attacker probing control-plane tables the same thing a disk error tells an
/// honest client.
#[derive(Debug)]
pub enum PushBatchError {
    /// M6-B2DE1 §4 — the batch touched a control-plane or internal table.
    ControlPlaneForbidden(String),
    /// M6-B2DE3 §3 — a change carried a table_name that is not a canonical identifier. The
    /// server stores it as a bound value (no injection here), but a poisoned identifier in the
    /// shared changelog would detonate on every client that later applies it — so it is refused
    /// at the source. A malformed request, not a server fault: 400.
    InvalidIdentifier(String),
    /// M6-B3A §4 — a canonical, non-forbidden table that is NOT in the business-schema allowlist.
    /// `some_new_table` is no longer accepted by default. A malformed request: 400.
    TableNotAllowed(String),
    /// M6-B3A §5/§6 — the change violates the payload contract: a disallowed or non-canonical
    /// field, a malformed/oversized payload, or an operation the table does not permit. Carries
    /// the stable code so the operator log is specific. The confirmed products+invalid-key
    /// poisoning is refused here. A malformed request: 400.
    SchemaViolation { code: &'static str, table: String },
    Db(rusqlite::Error),
    /// B2-I1 — a `change_id` that is not a canonical lower-case UUID. A malformed request: 400.
    ChangeIdInvalid,
    /// B2-I1 — a `change_id` the log already holds with DIFFERENT content (or twice in one batch with different
    /// content). Never overwritten, never silently dropped: the whole batch writes nothing and the conflicting
    /// kennungen are named in a 409 answer.
    ChangeIdConflict(Vec<String>),
    /// B2-G2 — Gruppenangaben unvollständig oder widersprüchlich (nicht alle drei, Position außerhalb 1..n, keine
    /// Kennung, andere Größe als die schon gestagten Teile). Ein fehlerhafter Antrag: 400, der Stapel schreibt nichts.
    GroupInvalid,
    /// §11 — the batch committed to the changelog but the legacy-activity invalidation could
    /// not be written. This must fail the whole push: a client landing data while the
    /// "everything is enrolled" flag silently survives is exactly the state §11 forbids.
    ActivityMarkFailed,
}

impl From<rusqlite::Error> for PushBatchError {
    fn from(e: rusqlite::Error) -> Self {
        PushBatchError::Db(e)
    }
}

/// B2-I1 — die Bestätigung EINES Eintrags, in der Reihenfolge der Anfrage. `committed`: neu im Log (`server_id`);
/// `duplicate`: dieselbe Kennung mit demselben Inhalt stand schon dort (`server_id` der vorhandenen Zeile). Erst nach
/// dem COMMIT des Stapels herausgegeben — keine Bestätigung vor dem dauerhaften Server-Commit.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PushAck {
    pub change_id: Option<String>,
    pub status: &'static str,
    pub server_id: i64,
}

/// B2-I1 — eine Kennung ist eine kanonische UUID in Kleinbuchstaben (36 Zeichen, Bindestriche an 8/13/18/23).
pub fn is_change_id(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

/// Der bisherige Vertrag (Anzahl NEU angelegter Zeilen) — für Aufrufer, die keine Einzelbestätigung brauchen.
pub fn apply_legacy_push_batch(
    conn: &mut rusqlite::Connection,
    tenant_id: &str,
    branch_id: &str,
    user_id: &str,
    now: &str,
    changes: &[SyncPushChange],
) -> Result<usize, PushBatchError> {
    apply_legacy_push_batch_acked(conn, tenant_id, branch_id, user_id, now, changes)
        .map(|acks| acks.iter().filter(|a| a.status == "committed").count())
}

pub fn apply_legacy_push_batch_acked(
    conn: &mut rusqlite::Connection,
    tenant_id: &str,
    branch_id: &str,
    user_id: &str,
    now: &str,
    changes: &[SyncPushChange],
) -> Result<Vec<PushAck>, PushBatchError> {
    // M6-B2DE1 §4 — isolate the control plane BEFORE the write lock and BEFORE any insert.
    //
    // Checked up front, across the WHOLE batch: the legacy sync is all-or-nothing, and a
    // batch that carries one forbidden row must write ZERO rows — not "everything up to the
    // bad one". A single `enrolled_devices` or `users` change poisons the entire batch. This
    // is a denylist (`SyncTablePolicy`), so normal business tables are untouched and there is
    // no certificate requirement and no blackout — only trust/identity tables are refused.
    for change in changes {
        // B2-I1 — eine mitgeschickte Kennung muss eine kanonische UUID sein; sonst schreibt der Stapel nichts.
        if let Some(cid) = &change.change_id {
            if !is_change_id(cid) {
                eprintln!("[sync] push refused: SYNC_CHANGE_ID_INVALID");
                return Err(PushBatchError::ChangeIdInvalid);
            }
        }
        // B2-G2 — Gruppe: alle drei Angaben oder keine, nur mit Kennung, Kennung der Gruppe eine UUID, 1 <= seq <= size.
        match (&change.group_id, change.group_seq, change.group_size) {
            (None, None, None) => {}
            (Some(gid), Some(seq), Some(size))
                if change.change_id.is_some() && is_change_id(gid) && size >= 1 && seq >= 1 && seq <= size
                    && (size == 1 || change.group_checksum.as_deref().is_some_and(is_group_checksum)) => {}
            _ => {
                eprintln!("[sync] push refused: SYNC_GROUP_INVALID");
                return Err(PushBatchError::GroupInvalid);
            }
        }
        if super::sync_policy::is_forbidden(&change.table_name) {
            // M6-B2DE4 §3 — never log the untrusted value raw. The refusal itself is the log; the
            // table name is redacted (bounded, control-chars stripped) in case a caller crafts one.
            eprintln!(
                "[sync] push refused: {} ({})",
                super::sync_policy::ERR_CONTROL_PLANE_TABLE_FORBIDDEN,
                super::sync_policy::redact_identifier(&change.table_name)
            );
            return Err(PushBatchError::ControlPlaneForbidden(change.table_name.clone()));
        }
        // M6-B2DE3 §3 — refuse a table_name that is not a canonical identifier. Stored here as a
        // bound value, so this is not an injection sink on the server — but it keeps a poisoned
        // identifier out of the shared changelog, where a client's apply path WOULD interpolate
        // it. No real business table is non-canonical, so this never rejects legitimate traffic;
        // the client validates again on apply (defence in depth).
        if super::sync_policy::validate_sync_table_name(&change.table_name).is_err() {
            // §3 — the untrusted value is REDACTED (a crafted table_name may carry newlines,
            // control bytes or a megabyte of data). Never the raw value in a log line.
            eprintln!(
                "[sync] push refused: {} ({})",
                super::sync_policy::ERR_TABLE_NAME_INVALID,
                super::sync_policy::redact_identifier(&change.table_name)
            );
            return Err(PushBatchError::InvalidIdentifier(change.table_name.clone()));
        }
        // M6-B3A §4 — the business allowlist. A canonical, non-forbidden name that is NOT in the
        // manifest is refused (SYNC_TABLE_NOT_ALLOWED) — `some_new_table` is no longer accepted by
        // default. Closes M6_FULL_BUSINESS_TABLE_ALLOWLIST_OPEN at the push ingress.
        if !super::sync_schema::is_business_table(&change.table_name) {
            eprintln!(
                "[sync] push refused: {} ({})",
                super::sync_schema::ERR_TABLE_NOT_ALLOWED,
                super::sync_policy::redact_identifier(&change.table_name)
            );
            return Err(PushBatchError::TableNotAllowed(change.table_name.clone()));
        }
        // M6-B3A1 §3 — the operation must be one the table's contract permits. allowed_operations is
        // the EXACT per-table set a production writer emits (not a blanket insert/update/delete), so an
        // insert into an update-only table, or a delete on an insert-only ledger, is refused here.
        if !super::sync_schema::is_operation_allowed(&change.table_name, &change.action) {
            eprintln!(
                "[sync] push refused: {} (op {} not permitted for table {})",
                super::sync_schema::ERR_OPERATION_NOT_ALLOWED,
                super::sync_policy::redact_identifier(&change.action),
                super::sync_policy::redact_identifier(&change.table_name)
            );
            return Err(PushBatchError::SchemaViolation {
                code: super::sync_schema::ERR_OPERATION_NOT_ALLOWED,
                table: change.table_name.clone(),
            });
        }
        // M6-B3A §5/§6 — insert/update payloads must satisfy the field/shape/limit contract. DELETE
        // carries no data contract (canonical, allow-listed table + bound record_id is enough). The
        // confirmed poisoning case — a canonical allow-listed table (`products`) carrying an invalid
        // or non-allowed payload column — is refused HERE, at the source, before it lands in the
        // changelog. Only a bounded, redacted diagnostic is logged: never the raw payload/fields.
        if change.action == "insert" || change.action == "update" {
            if let Err(code) = super::sync_schema::validate_business_payload(&change.table_name, &change.data) {
                eprintln!(
                    "[sync] push refused: {} (table {}, payload_hash {})",
                    code,
                    super::sync_policy::redact_identifier(&change.table_name),
                    super::sync_schema::digest_hex(&change.data)
                );
                return Err(PushBatchError::SchemaViolation { code, table: change.table_name.clone() });
            }
        }
    }

    // IMMEDIATE: take the write lock up front instead of upgrading mid-batch.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

    let mut acks: Vec<PushAck> = Vec::with_capacity(changes.len());
    let mut conflicts: Vec<String> = Vec::new();
    for change in changes {
        // `?` drops `tx` → rusqlite's Drop rolls back → zero rows survive a failure.
        let Some(cid) = &change.change_id else {
            // Historischer Eintrag ohne Kennung: unverändert wie bisher, nichts wird erfunden.
            tx.execute(
                "INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                rusqlite::params![tenant_id, branch_id, change.table_name, change.record_id, change.action, change.data, user_id, now],
            )?;
            acks.push(PushAck { change_id: None, status: "committed", server_id: tx.last_insert_rowid() });
            continue;
        };
        // B2-I1 — Idempotenz: dieselbe Kennung steht schon im Log (frühere Übertragung, verlorene Antwort, Neustart,
        // wiederhergestellte Sicherung, oder zweimal in diesem Stapel). Gleicher Inhalt → Wiederholung; anderer
        // Inhalt → ausdrücklicher Konflikt, nie überschreiben.
        let existing: Option<(i64, String, String, String, String)> = tx
            .query_row(
                "SELECT id, table_name, record_id, action, data FROM sync_changelog
                  WHERE tenant_id = ?1 AND operation_id = ?2",
                rusqlite::params![tenant_id, cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        if let Some((server_id, t, rec, a, d)) = existing {
            if t == change.table_name && rec == change.record_id && a == change.action && d == change.data {
                acks.push(PushAck { change_id: Some(cid.clone()), status: "duplicate", server_id });
            } else {
                conflicts.push(cid.clone());
            }
            continue;
        }
        // B2-G2 — ein Teil einer Gruppe mit mehr als einem Eintrag geht ins Staging, nie einzeln in den Log. Ist die
        // Gruppe danach vollständig (Anzahl = Größe, Positionen 1..n lückenlos), wandert sie als Ganzes, in der
        // Reihenfolge ihrer Positionen und in DIESER Transaktion, in den Log (zusammenhängende Ids).
        if let (Some(gid), Some(seq), Some(size)) = (&change.group_id, change.group_seq, change.group_size) {
            if size > 1 {
                let staged: Option<(String, i64, i64, String, String, String, String, Option<String>)> = tx
                    .query_row(
                        "SELECT group_id, group_seq, group_size, table_name, record_id, action, data, group_checksum FROM sync_group_staging
                          WHERE tenant_id = ?1 AND change_id = ?2",
                        rusqlite::params![tenant_id, cid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
                    )
                    .optional()?;
                if let Some((g, s, n, t, rec, a, d, sum)) = staged {
                    // Wiederholung eines schon gestagten Teils (verlorene Antwort, Neustart): idempotent — nur unverändert,
                    // mit derselben Prüfsumme (§11.6).
                    if g == *gid && s == seq && n == size && t == change.table_name && rec == change.record_id && a == change.action && d == change.data
                        && sum == change.group_checksum {
                        acks.push(PushAck { change_id: Some(cid.clone()), status: "staged", server_id: 0 });
                    } else {
                        conflicts.push(cid.clone());
                    }
                    continue;
                }
                // Alle Teile einer Gruppe nennen dieselbe Größe.
                let other: Option<(i64, Option<String>)> = tx
                    .query_row(
                        "SELECT group_size, group_checksum FROM sync_group_staging WHERE tenant_id = ?1 AND group_id = ?2 LIMIT 1",
                        rusqlite::params![tenant_id, gid],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                // Alle Teile nennen dieselbe Größe und dieselbe Prüfsumme.
                if other.as_ref().is_some_and(|(n, s)| *n != size || *s != change.group_checksum) {
                    eprintln!("[sync] push refused: SYNC_GROUP_INVALID (size mismatch)");
                    return Err(PushBatchError::GroupInvalid);
                }
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO sync_group_staging (tenant_id, branch_id, group_id, group_seq, group_size, change_id,
                         table_name, record_id, action, data, user_id, created_at, staged_at, group_checksum)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ?13)",
                    rusqlite::params![tenant_id, branch_id, gid, seq, size, cid, change.table_name, change.record_id, change.action, change.data, user_id, now,
                                      change.group_checksum],
                )?;
                if inserted == 0 {
                    // Dieselbe Position mit einer anderen Kennung: widersprüchlich.
                    conflicts.push(cid.clone());
                    continue;
                }
                let (count, lo, hi): (i64, i64, i64) = tx.query_row(
                    "SELECT COUNT(*), COALESCE(MIN(group_seq), 0), COALESCE(MAX(group_seq), 0) FROM sync_group_staging
                      WHERE tenant_id = ?1 AND group_id = ?2",
                    rusqlite::params![tenant_id, gid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                if count == size && lo == 1 && hi == size {
                    // §11.6 — Vollständigkeit, Inhalt und Reihenfolge: die Prüfsumme über die gestagten Positionen muss der
                    // genannten entsprechen; sonst geht NICHTS in den Log (ganzer Stapel zurück, Gruppe bleibt sichtbar gestagt).
                    let computed = staged_group_checksum(&tx, tenant_id, gid, size)?;
                    if change.group_checksum.as_deref() != Some(computed.as_str()) {
                        eprintln!("[sync] push refused: SYNC_GROUP_INVALID (checksum mismatch)");
                        return Err(PushBatchError::GroupInvalid);
                    }
                    tx.execute(
                        "INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at,
                                                     operation_id, protocol_version, group_id, group_seq, group_size, group_checksum)
                         SELECT tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at,
                                change_id, 3, group_id, group_seq, group_size, group_checksum
                           FROM sync_group_staging WHERE tenant_id = ?1 AND group_id = ?2 ORDER BY group_seq",
                        rusqlite::params![tenant_id, gid],
                    )?;
                    tx.execute(
                        "DELETE FROM sync_group_staging WHERE tenant_id = ?1 AND group_id = ?2",
                        rusqlite::params![tenant_id, gid],
                    )?;
                    let server_id: i64 = tx.query_row(
                        "SELECT id FROM sync_changelog WHERE tenant_id = ?1 AND operation_id = ?2",
                        rusqlite::params![tenant_id, cid],
                        |r| r.get(0),
                    )?;
                    // Frühere Teile DIESES Stapels sind jetzt ebenfalls festgeschrieben.
                    for ack in acks.iter_mut() {
                        if ack.status != "staged" { continue; }
                        let Some(other) = ack.change_id.clone() else { continue };
                        let moved: Option<i64> = tx
                            .query_row(
                                "SELECT id FROM sync_changelog WHERE tenant_id = ?1 AND operation_id = ?2 AND group_id = ?3",
                                rusqlite::params![tenant_id, other, gid],
                                |r| r.get(0),
                            )
                            .optional()?;
                        if let Some(id) = moved { ack.status = "committed"; ack.server_id = id; }
                    }
                    acks.push(PushAck { change_id: Some(cid.clone()), status: "committed", server_id });
                } else {
                    acks.push(PushAck { change_id: Some(cid.clone()), status: "staged", server_id: 0 });
                }
                continue;
            }
        }
        if change.group_id.is_some() {
            // B2-G2 — Einzelgruppe (Größe 1): direkt, mit ihren Gruppenangaben.
            tx.execute(
                "INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at,
                                             operation_id, protocol_version, group_id, group_seq, group_size)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 3, ?10, ?11, ?12)",
                rusqlite::params![tenant_id, branch_id, change.table_name, change.record_id, change.action, change.data, user_id, now, cid,
                                  change.group_id, change.group_seq, change.group_size],
            )?;
        } else {
            tx.execute(
                "INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at,
                                             operation_id, protocol_version)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 3)",
                rusqlite::params![tenant_id, branch_id, change.table_name, change.record_id, change.action, change.data, user_id, now, cid],
            )?;
        }
        acks.push(PushAck { change_id: Some(cid.clone()), status: "committed", server_id: tx.last_insert_rowid() });
    }
    if !conflicts.is_empty() {
        eprintln!("[sync] push 409: SYNC_CHANGE_ID_CONFLICT ({} change(s))", conflicts.len());
        return Err(PushBatchError::ChangeIdConflict(conflicts)); // `tx` fällt → Rollback, der Stapel schreibt nichts
    }

    // M6-B2DE1 §10/§11 — legacy activity, marked in the SAME transaction as the batch.
    //
    // This is observation, not a gate: the batch was already accepted above, and this cannot
    // reject it. But if an owner has attested the inventory complete, a legacy push proves an
    // un-enrolled device is still writing, which invalidates that completeness claim. Doing it
    // in this transaction is the §11 crash-safety contract: the changelog rows and the
    // readiness invalidation commit together or not at all — a client can never land data
    // while the "everything is enrolled" flag silently survives. `record_legacy_activity`
    // no-ops when there is no attestation, so normal pre-cutover operation is untouched.
    super::cutover::record_legacy_activity(&tx, tenant_id, branch_id, now)
        .map_err(|_| PushBatchError::ActivityMarkFailed)?;

    tx.commit()?;
    Ok(acks)
}

/// M6-B3A4 §3 — does the request carry a JSON content-type? Restores the check the pre-B3A `Json`
/// extractor performed and the B3A `Bytes` switch silently dropped. Mirrors axum's `json_content_type`:
/// `application/json`, `application/json; charset=…` (parameters ignored) and any
/// `application/<vendor>+json` suffix are JSON; a missing header, `text/plain` and
/// `application/octet-stream` are not. Dependency-free (no `mime` crate) and case-insensitive on the
/// media type — every supported producer (desktop + mobile uploader, v0.8.23 + current) sends
/// `application/json`, so requiring a JSON content-type refuses nothing legitimate.
fn is_json_content_type(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(axum::http::header::CONTENT_TYPE) else {
        return false;
    };
    let Ok(text) = value.to_str() else {
        return false;
    };
    // media type = everything before the first ';' (drop parameters like charset), trimmed+lowercased
    let media = text.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    media == "application/json" || (media.starts_with("application/") && media.ends_with("+json"))
}

/// MEDIA-DOCUMENTS — der Rohweg nimmt genau EINEN angekuendigten Typ. Parameter wie `;charset=…`
/// werden abgeschnitten wie oben; ein fehlender Kopf ist keine Ankuendigung, also ein Nein. Ueber
/// die BYTES entscheiden weiterhin ihre fuehrenden Zeichen — dieser Riegel ist der frueheste,
/// nicht der einzige.
fn is_pdf_content_type(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(axum::http::header::CONTENT_TYPE) else {
        return false;
    };
    let Ok(text) = value.to_str() else {
        return false;
    };
    text.split(';').next().unwrap_or("").trim().to_ascii_lowercase() == "application/pdf"
}

/// `products.edit` nach `ROLE_PERMISSIONS` (`src/core/auth/role-permissions.ts`) über `canonicalRole`:
/// ADMIN, MANAGER und SALES haben es (unbekannte Namen fallen dort auf SALES); nur ACCOUNTANT
/// (Altname `backoffice`) nicht. Eine leere Rolle ist schon vorher abgewiesen.
fn role_may_edit_products(role: &str) -> bool {
    !matches!(role.trim(), "ACCOUNTANT" | "backoffice")
}

// LEGACY-SYNC-RETIRED — der generische Zeilen-Abgleich (`/sync/push`, `/sync/pull`) ist kein
// Fernweg mehr. PC2 und Handy schreiben ausschliesslich ueber die geprueften Geschaeftsbefehle
// (`/api/command`, `/api/mobile/upload`, …). Ein normales Anmelde-Token — gleich welcher Rolle —
// schaltet diese Routen NICHT frei: sie antworten fail-closed 403 `LEGACY_SYNC_DISABLED`, bevor
// irgendetwas gelesen oder geschrieben wird. Einzig der eigene Prozess dieses Primary (das von
// DIESEM Serverlauf ausgestellte Selbst-Token, nie von aussen erlangbar) spiegelt weiter in seinen
// eigenen Server — das ist kein Fernweg. Es wird nichts geloescht.
pub const ERR_LEGACY_SYNC_DISABLED: &str = "LEGACY_SYNC_DISABLED";

/// Ist der Absender der eigene Prozess dieses Servers? Die Entscheidung fiel schon in der
/// Middleware (`reauthorize`): der Selbst-Absender kommt dort NUR mit dem von diesem Serverlauf
/// ausgestellten Token durch; ein fremdes Token mit demselben Namen ist bereits 401. Jedes normale
/// Anmelde-Token hat einen echten Benutzer als `sub` und fällt hier durch.
fn legacy_sync_caller_is_self(claims: &Claims) -> bool {
    claims.sub == super::reauthorize::SELF_PRINCIPAL_ID
}

fn legacy_sync_disabled() -> axum::response::Response {
    use axum::response::IntoResponse;
    (
        StatusCode::FORBIDDEN,
        Json(serde_json::json!({
            "error": ERR_LEGACY_SYNC_DISABLED,
            "message": "The legacy row sync is retired. Update this device; it writes through the main computer's commands.",
        })),
    )
        .into_response()
}

async fn sync_push(
    state: State<Arc<AppState>>,
    claims: Extension<Claims>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    if !legacy_sync_caller_is_self(&claims) {
        eprintln!("[sync] push refused: {ERR_LEGACY_SYNC_DISABLED} (not this primary's own process)");
        return legacy_sync_disabled();
    }
    sync_push_apply(state, claims, headers, body).await.into_response()
}

async fn sync_pull(
    state: State<Arc<AppState>>,
    claims: Extension<Claims>,
    params: Query<PullParams>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    if !legacy_sync_caller_is_self(&claims) {
        return legacy_sync_disabled();
    }
    sync_pull_read(state, claims, params).await.into_response()
}

async fn sync_push_apply(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    // M6-B3A4 §3 — the request headers, read ONLY to enforce the JSON content-type contract below. A
    // FromRequestParts extractor, so it precedes the Bytes body extractor.
    headers: HeaderMap,
    // M6-B3A1 §6 — take the RAW body (not the `Json` extractor) so a duplicate JSON key can be caught
    // BEFORE serde_json collapses it to the last value. Bytes must be the last extractor.
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), StatusCode> {
    // M6-B2A — central write gate. The ONLY state that may accept sync writes is a
    // primary whose recorded binding matches this installation. `should_serve()` already
    // kept client/unconfigured from listening at all; this catches read_only (a copied or
    // restored server DB) and is defence in depth for every future caller.
    if !state.primary_state.may_write_sync() {
        eprintln!(
            "[sync] push refused: {} (state '{}')",
            if state.primary_state == super::primary::State::ReadOnly {
                super::primary::ERR_SERVER_READ_ONLY
            } else {
                super::primary::ERR_PRIMARY_NOT_CONFIGURED
            },
            state.primary_state.as_str()
        );
        return Err(StatusCode::FORBIDDEN);
    }

    // M6-B3A4 §3 — restore the JSON content-type contract. Checked AFTER the write gate so a
    // non-writable server answers a uniform 403 (revealing no media-type policy), matching the
    // established B3A gate-first order. On a writable primary a non-JSON body (missing header,
    // text/plain, application/octet-stream) is 415 before the body is scanned or parsed. Every
    // supported producer sends `application/json`, so no legitimate client is refused.
    if !is_json_content_type(&headers) {
        eprintln!("[sync] push 415: unsupported media type (expected application/json)");
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }

    // M6-B3A1 §6 — refuse a raw body carrying a duplicate JSON key at the envelope level (two
    // `table_name`, `action`, `record_id`, `data`, …) before serde collapses it. The inner `data`
    // payload's own duplicate keys are refused later by the per-change field/shape validation. So no
    // duplicate — envelope or payload — can slip a value past the table/field/operation allowlists.
    let raw = std::str::from_utf8(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    if super::sync_schema::contains_duplicate_json_key(raw) {
        eprintln!(
            "[sync] push 400: {} (duplicate key in the push body)",
            super::sync_schema::ERR_PAYLOAD_DUPLICATE_KEY
        );
        return Err(StatusCode::BAD_REQUEST);
    }
    let req: SyncPushRequest = serde_json::from_str(raw).map_err(|_| StatusCode::BAD_REQUEST)?;

    let mut db = state.db.lock().await;
    let now = chrono::Utc::now().to_rfc3339();

    // B2-I1 — ein Kennungskonflikt ist eine ausdrückliche, benannte Antwort (409 mit den Kennungen), kein stummer Fehler.
    let outcome = apply_legacy_push_batch_acked(
        &mut db,
        &claims.tenant_id,
        &claims.branch_id,
        &claims.sub,
        &now,
        &req.changes,
    )
    ;
    let acks = match outcome {
        Err(PushBatchError::ChangeIdConflict(ids)) => {
            return Ok((StatusCode::CONFLICT, Json(serde_json::json!({ "error": "SYNC_CHANGE_ID_CONFLICT", "conflicts": ids }))));
        }
        other => other,
    }
    .map_err(|e| match e {
        // §4 — a forbidden table is a policy decision (403), not a server fault (500).
        // Answering 500 here would tell someone probing `enrolled_devices` the same thing a
        // disk error tells an honest client; 403 says "no" without the noise. The table name
        // and its policy class go to the operator log — useful for "why was my push refused?"
        // without echoing anything back to the caller.
        PushBatchError::ControlPlaneForbidden(table) => {
            // The name matched an exact control-plane entry (so it is a known, canonical token),
            // but redact it anyway for a single, uniform logging rule — no raw wire values.
            eprintln!(
                "[sync] push 403: table {} is {}",
                super::sync_policy::redact_identifier(&table),
                super::sync_policy::classify(&table).as_str()
            );
            StatusCode::FORBIDDEN
        }
        // §3 — a malformed identifier is a bad request, distinct from a policy refusal (403) and
        // a disk fault (500). 400 says "this could never be a real table" without the noise, and
        // the untrusted value is redacted.
        PushBatchError::InvalidIdentifier(table) => {
            eprintln!(
                "[sync] push 400: table name {} is not a canonical identifier",
                super::sync_policy::redact_identifier(&table)
            );
            StatusCode::BAD_REQUEST
        }
        // M6-B3A §4 — a canonical but non-allow-listed table. A bad request, redacted.
        PushBatchError::TableNotAllowed(table) => {
            eprintln!(
                "[sync] push 400: {} — table {} is not in the business allowlist",
                super::sync_schema::ERR_TABLE_NOT_ALLOWED,
                super::sync_policy::redact_identifier(&table)
            );
            StatusCode::BAD_REQUEST
        }
        // M6-B3A §5/§6 — a payload/operation contract violation. A bad request; the stable code and
        // the redacted table name are logged, never the raw payload.
        PushBatchError::SchemaViolation { code, table } => {
            eprintln!(
                "[sync] push 400: {} — table {}",
                code,
                super::sync_policy::redact_identifier(&table)
            );
            StatusCode::BAD_REQUEST
        }
        PushBatchError::Db(err) => {
            eprintln!("[sync] push 500: database error: {err}");
            StatusCode::INTERNAL_SERVER_ERROR
        }
        PushBatchError::ActivityMarkFailed => {
            eprintln!("[sync] push 500: could not persist legacy-activity invalidation");
            StatusCode::INTERNAL_SERVER_ERROR
        }
        PushBatchError::ChangeIdInvalid => StatusCode::BAD_REQUEST,
        PushBatchError::GroupInvalid => StatusCode::BAD_REQUEST,
        PushBatchError::ChangeIdConflict(_) => StatusCode::CONFLICT, // oben schon beantwortet
    })?;
    let count = acks.iter().filter(|a| a.status == "committed").count();

    // B2-I1 — je Eintrag eine Bestätigung, in der Reihenfolge der Anfrage, erst nach dem COMMIT.
    Ok((StatusCode::OK, Json(serde_json::json!({ "synced": count, "results": acks }))))
}

#[derive(Deserialize)]
struct PullParams {
    since: Option<i64>,
}

/// M6-B2DE1 §5 / M6-B2DE4 §4 — split a scanned changelog window into what a legacy client may see,
/// how far its cursor may advance, and WHY each withheld row was withheld.
///
/// A pure function so the cursor contract can be tested without a live server (S9/S10). Two
/// classes of row are withheld — control-plane rows (a trust/identity table leaked into the
/// changelog) and rows whose `table_name` is not a canonical identifier (a poisoned identifier a
/// client must never interpolate). Both are dropped from the response but STILL counted by
/// `scanned_max`, so neither can become a permanent head-of-line block. The two counts are kept
/// SEPARATE (§4 diagnostics: `control_plane_filtered` vs `invalid_identifier`) — no raw attacker
/// value is retained. Business rows in the same window are untouched.
/// M6-B3A §8 — one changelog row the pull will WITHHOLD and permanently quarantine (never deliver),
/// so the cursor can advance past it without a head-of-line stall. The raw `table_name`/`record_id`/
/// `data` are kept only to compute a redacted name + hashes at persist time; never logged raw.
pub struct QuarantineCandidate {
    pub change_id: i64,
    pub table_name: String,
    pub record_id: String,
    pub data: String,
    pub reason_code: &'static str,
}

pub struct PullFilter {
    pub delivered: Vec<SyncChange>,
    pub scanned_max: i64,
    // §8 separated diagnostics.
    pub control_plane_filtered: usize,       // filtered only (expected internal/control rows)
    pub invalid_identifier_quarantined: usize,
    pub unknown_table_quarantined: usize,
    pub invalid_field_quarantined: usize,
    pub invalid_payload_quarantined: usize,
    // Every row that must be durably quarantined BEFORE the cursor may advance past it.
    pub to_quarantine: Vec<QuarantineCandidate>,
}

/// M6-B2DE1 §5 / M6-B3A §8 — split a scanned changelog window into what a legacy client may see, what
/// must be quarantined (and why), and how far the cursor may advance. A pure function so the whole
/// contract is unit-testable without a live server:
///   • valid allow-listed business row      → deliver
///   • control-plane / internal row          → filter (expected; not quarantined)
///   • non-canonical table identifier         → quarantine (SYNC_TABLE_NAME_INVALID)
///   • canonical but unknown table            → quarantine (SYNC_TABLE_NOT_ALLOWED)
///   • disallowed / non-canonical field        → quarantine (SYNC_FIELD_NOT_ALLOWED / _COLUMN_NAME_INVALID)
///   • malformed / oversized payload           → quarantine (SYNC_PAYLOAD_INVALID / _TOO_LARGE)
/// `scanned_max` is the highest id LOOKED AT — the cursor may reach it only once every withheld row
/// up to it is durably quarantined (enforced in `sync_pull`). No raw attacker value is retained here.
fn filter_forbidden_for_pull(rows: Vec<SyncChange>, since_id: i64) -> PullFilter {
    let scanned_max = rows.last().map(|c| c.id).unwrap_or(since_id);
    let mut delivered = Vec::new();
    let mut control_plane_filtered = 0usize;
    let mut invalid_identifier_quarantined = 0usize;
    let mut unknown_table_quarantined = 0usize;
    let mut invalid_field_quarantined = 0usize;
    let mut invalid_payload_quarantined = 0usize;
    let mut to_quarantine: Vec<QuarantineCandidate> = Vec::new();
    let mut quarantine = |c: &SyncChange, code: &'static str, counter: &mut usize| {
        *counter += 1;
        to_quarantine.push(QuarantineCandidate {
            change_id: c.id,
            table_name: c.table_name.clone(),
            record_id: c.record_id.clone(),
            data: c.data.clone(),
            reason_code: code,
        });
    };
    for c in rows {
        // The SAME classifier the client's `changeContractViolation` uses — so a row the client
        // would refuse on apply is exactly a row the server withholds on pull.
        match super::sync_schema::change_contract_violation(&c.table_name, &c.action, &c.data) {
            // A valid, allow-listed business row (incl. a DELETE, which has no payload contract).
            None => delivered.push(c),
            // Control-plane / internal rows are EXPECTED to be withheld (the server never should have
            // stored them; they are filtered, not quarantined — no operator follow-up needed).
            Some(code) if code == super::sync_policy::ERR_CONTROL_PLANE_TABLE_FORBIDDEN => {
                control_plane_filtered += 1;
            }
            Some(code) if code == super::sync_policy::ERR_TABLE_NAME_INVALID => {
                quarantine(&c, code, &mut invalid_identifier_quarantined);
            }
            Some(code) if code == super::sync_schema::ERR_TABLE_NOT_ALLOWED => {
                quarantine(&c, code, &mut unknown_table_quarantined);
            }
            Some(code)
                if code == super::sync_schema::ERR_FIELD_NOT_ALLOWED
                    || code == super::sync_schema::ERR_COLUMN_NAME_INVALID =>
            {
                quarantine(&c, code, &mut invalid_field_quarantined);
            }
            // SYNC_PAYLOAD_INVALID / SYNC_PAYLOAD_TOO_LARGE (incl. a disallowed operation).
            Some(code) => {
                quarantine(&c, code, &mut invalid_payload_quarantined);
            }
        }
    }
    PullFilter {
        delivered,
        scanned_max,
        control_plane_filtered,
        invalid_identifier_quarantined,
        unknown_table_quarantined,
        invalid_field_quarantined,
        invalid_payload_quarantined,
        to_quarantine,
    }
}

/// M6-B3A §8 — durably quarantine every withheld row in ONE immediate transaction, BEFORE the pull
/// returns its cursor. Deduped by `change_id` (idempotent re-scan bumps `occurrence_count`). Only a
/// redacted table name and hashes are stored — never raw payloads or secrets. `Err(())` on any DB
/// failure so `sync_pull` returns 500 and the client cursor does NOT advance past unquarantined rows.
fn persist_pull_quarantine(
    db: &mut rusqlite::Connection,
    tenant_id: &str,
    branch_id: &str,
    now: &str,
    rows: &[QuarantineCandidate],
) -> Result<(), ()> {
    if rows.is_empty() {
        return Ok(());
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| ())?;
    for q in rows {
        let existing: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM sync_change_quarantine WHERE change_id = ?1",
                rusqlite::params![q.change_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| ())?;
        if existing.is_some() {
            tx.execute(
                "UPDATE sync_change_quarantine SET occurrence_count = occurrence_count + 1, \
                 last_seen_at = ?2, reason_code = ?3 WHERE change_id = ?1",
                rusqlite::params![q.change_id, now, q.reason_code],
            )
            .map_err(|_| ())?;
        } else {
            tx.execute(
                "INSERT INTO sync_change_quarantine \
                 (quarantine_id, change_id, source, tenant_id, branch_id, table_name_redacted, \
                  record_id_hash, payload_hash, reason_code, first_seen_at, last_seen_at, \
                  occurrence_count, state) \
                 VALUES (?1, ?2, 'pull_scan', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, 1, 'open')",
                rusqlite::params![
                    format!("q:{}", q.change_id),
                    q.change_id,
                    tenant_id,
                    branch_id,
                    super::sync_policy::redact_identifier(&q.table_name),
                    super::sync_schema::digest_hex(&q.record_id),
                    super::sync_schema::digest_hex(&q.data),
                    q.reason_code,
                    now,
                ],
            )
            .map_err(|_| ())?;
        }
    }
    tx.commit().map_err(|_| ())
}

/// M6-B2DE4 §7 — persist the legacy-activity marking for a successful pull in its OWN immediate
/// transaction. Returns `Err(())` if it cannot be persisted, so `sync_pull` must not return a
/// successful response — the pull's success and the readiness invalidation are one fate.
/// `record_legacy_activity` no-ops when there is no attestation, so ordinary pre-cutover pulling
/// is unaffected. Extracted so this exact contract is testable without a live axum handler.
fn record_pull_activity(
    db: &mut rusqlite::Connection,
    tenant_id: &str,
    branch_id: &str,
    now: &str,
) -> Result<(), ()> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| ())?;
    super::cutover::record_legacy_activity(&tx, tenant_id, branch_id, now).map_err(|_| ())?;
    tx.commit().map_err(|_| ())
}

/// MOBILE-04B2A8-I1 — authenticated mobile upload ingress. The ONLY wire path that turns a mobile
/// submission into a claimable job: it hands the request to the exactly-once SSOT `accept_upload`
/// (idempotency key = tenant+branch+ORIGIN-user+uploadEventId; same event+hash → replay, same event +
/// different hash → conflict; files staged BEFORE the DB commit, so a crash never leaves an accepted job
/// without a verifiable staged file). Trust boundary: tenant/branch/user come EXCLUSIVELY from the
/// verified JWT `Claims` — never from the body; any scope keys inside `metadata` are inert. No filename,
/// path or MIME is trusted (bytes only; content-addressed staging; decode-integrity in validate_batch).
async fn mobile_upload_ingress(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), StatusCode> {
    // Fail-closed write gate: only a writable primary may accept uploads (a client / read-only server
    // answers a uniform 403 and never stages a byte or writes an inbox row).
    if !state.primary_state.may_write_sync() {
        return Err(StatusCode::FORBIDDEN);
    }
    // Fail-closed role check: a verified JWT always carries a role; an empty one is refused.
    if claims.role.trim().is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    // Same right as `products.create` / `products.update` over `/api/command` (`products.edit`):
    // the finance role has it nowhere, so it may not create or re-price items from the phone either.
    if !role_may_edit_products(&claims.role) {
        return Err(StatusCode::FORBIDDEN);
    }
    // JSON content-type contract (same as /sync/push): a non-JSON body is 415 before it is parsed.
    if !is_json_content_type(&headers) {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let raw = std::str::from_utf8(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let req: MobileUploadIngressRequest =
        serde_json::from_str(raw).map_err(|_| StatusCode::BAD_REQUEST)?;
    // Metadata must be a JSON object; scope keys in it are ignored (the trusted context wins).
    if !req.metadata.is_object() {
        return Err(StatusCode::BAD_REQUEST);
    }
    // CONTRACT-V2 — an unknown protocol version is rejected up front (no staging/inbox). Supported: 1 (legacy)
    // and 2 (full-field). accept_upload re-checks this authoritatively before any staging.
    if !super::mobile_upload::MOBILE_UPLOAD_SUPPORTED_PROTOCOLS.contains(&req.protocol_version) {
        return Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "state": "rejected", "code": super::mobile_upload::ERR_UNSUPPORTED_PROTOCOL })),
        ));
    }
    // MOBILE-FIELDS — validate product-field metadata against the desktop SSOT BEFORE decoding/staging any
    // bytes, so an invalid request leaves NO inbox row and NO staged blob. v1 = validity only (old minimal
    // payloads stay valid); v2 = full field contract (required + dependsOn, same as the desktop create flow).
    // MOBILE-EDIT-S2 — ein Edit traegt KEIN vollstaendiges Produkt, sondern einen Patch aus wenigen
    // Textfeldern. Das Feld-Schema (Pflichtfelder, dependsOn) beschreibt das Anlegen eines Artikels
    // und passt darauf nicht; der Patch hat seinen eigenen, engeren Vertrag: nur die freigegebenen
    // Textspalten, nur Strings oder null, mindestens ein Feld. Er wird hier genauso streng geprueft,
    // bevor irgendetwas gespeichert wird.
    // Der Marker sitzt in der Metadata, nicht in `mode`: die Inbox-Tabelle laesst per CHECK nur
    // `mode='collection'` zu, und ein Umbau dieser CHECK-Bedingung waere ein Tabellen-Rebuild — genau das,
    // was die Migrationsdisziplin dieses Projekts nicht erlaubt. Die Metadata geht in den
    // payload_hash ein, der Marker ist also genauso bindend wie ein eigenes Feld.
    let kind = super::mobile_upload::mobile_job_kind(&req.metadata);
    let is_edit = kind != super::mobile_upload::MobileJobKind::Create;
    let kind_check = match kind {
        super::mobile_upload::MobileJobKind::TextEdit =>
            super::mobile_upload::validate_text_edit_metadata(&req.metadata),
        // MOBILE-EDIT-S3 — der Galerie-Plan wird gegen die MITGESCHICKTE Bildanzahl geprueft, bevor
        // ein einziges Byte dekodiert oder gespeichert wird: jedes Bild braucht seinen Platz im Plan,
        // und jede Entfernung nennt ihre stabile `link_id`.
        super::mobile_upload::MobileJobKind::GalleryEdit =>
            super::mobile_upload::validate_gallery_edit_metadata(&req.metadata, req.images.len()),
        // Ein `kind`, das diese Version nicht kennt, wird ausdruecklich abgelehnt — nicht als Create
        // durchgereicht in der Hoffnung, die Feld-Allowlist fange es schon ab.
        super::mobile_upload::MobileJobKind::Unknown =>
            Err(super::mobile_upload::ERR_UNKNOWN_JOB_KIND),
        super::mobile_upload::MobileJobKind::Create => Ok(()),
    };
    if let Err(code) = kind_check {
        return Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "state": "rejected", "code": code })),
        ));
    }
    if is_edit {
        // beide Edit-Arten haben ihren eigenen, engeren Vertrag — das Create-Feldschema passt nicht.
    } else if let Err(e) = super::mobile_field_schema::validate_metadata(&req.metadata, req.protocol_version) {
        return Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "state": "rejected", "code": e.code, "field": e.field, "message": e.message })),
        ));
    }
    // Cheap pre-checks before decoding bytes (accept_upload re-validates authoritatively): at least one
    // image for a create — an edit carries none — and never more than the hard cap.
    if (!is_edit && req.images.is_empty()) || req.images.len() > super::mobile_upload::MAX_UPLOAD_IMAGES {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    // Decode base64 image bytes (strict standard alphabet). A bad encoding is a 400.
    let mut raw_images = Vec::with_capacity(req.images.len());
    for im in &req.images {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(im.data_base64.trim())
            .map_err(|_| StatusCode::BAD_REQUEST)?;
        raw_images.push(super::mobile_upload::RawUploadImage {
            declared_mime: im.mime.clone(),
            bytes,
        });
    }
    // Trusted scope EXCLUSIVELY from the JWT — never from the request body.
    let trusted = super::mobile_upload::TrustedUploadContext {
        authenticated_user_id: claims.sub.clone(),
        tenant_id: claims.tenant_id.clone(),
        branch_id: claims.branch_id.clone(),
    };
    let submission = super::mobile_upload::UploadSubmission {
        protocol_version: req.protocol_version,
        upload_event_id: req.upload_event_id.clone(),
        entity_id: req.entity_id.clone(),
        mode: req.mode.clone(),
        metadata_json: serde_json::to_string(&req.metadata).unwrap_or_default(),
        images: raw_images,
    };
    let now = chrono::Utc::now().to_rfc3339();
    let mut db = state.db.lock().await;
    use super::mobile_upload::{accept_upload, UploadError, UploadOutcome};
    match accept_upload(&mut db, &state.mobile_staging_root, &trusted, &submission, &now) {
        Ok(UploadOutcome::Accepted { upload_event_id, payload_hash }) => Ok((
            StatusCode::CREATED,
            Json(serde_json::json!({ "state": "accepted", "uploadEventId": upload_event_id, "payloadHash": payload_hash })),
        )),
        Ok(UploadOutcome::Replay { upload_event_id, state: job_state, product_id, payload_hash }) => Ok((
            StatusCode::OK,
            Json(serde_json::json!({ "state": "replay", "jobState": job_state, "uploadEventId": upload_event_id, "productId": product_id, "payloadHash": payload_hash })),
        )),
        Ok(UploadOutcome::Conflict { upload_event_id }) => Ok((
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "state": "conflict", "uploadEventId": upload_event_id })),
        )),
        Ok(UploadOutcome::TargetConflict { upload_event_id }) => Ok((
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "state": "target_conflict", "uploadEventId": upload_event_id })),
        )),
        // A busy DB under contention is retryable (503) — NOT a business failure.
        Err(UploadError::Retryable) => Err(StatusCode::SERVICE_UNAVAILABLE),
        Err(UploadError::Db(_)) => Err(StatusCode::INTERNAL_SERVER_ERROR),
        // A validation reject (bad protocol/mode/no-images/too-many/decode) → 422 with the stable code.
        Err(e @ UploadError::Reject { .. }) => Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "state": "rejected", "code": e.code() })),
        )),
    }
}

/// MOBILE-GALLERY-CONFLICT — der Zustand EINES eigenen Handy-Auftrags. Liest nur.
///
/// Nach dem Speichern wartet das Telefon auf den angewandten Stand. Ohne diese Auskunft konnte es einen
/// echten Konflikt (Auftrag mit `MOBILE_GALLERY_BASELINE_CHANGED` beiseitegelegt) nicht von „noch nicht
/// angewandt" unterscheiden. Scope ausschliesslich aus dem JWT (Mandant, Filiale, Benutzer); ein fremder
/// oder unbekannter Auftrag ist 404. Nur der Primary fuehrt die Inbox — derselbe Riegel wie beim Hochladen.
async fn mobile_upload_status(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !state.primary_state.may_write_sync() {
        return Err(StatusCode::FORBIDDEN);
    }
    if claims.role.trim().is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    if id.trim().is_empty() || id.len() > 200 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let trusted = super::mobile_upload::TrustedUploadContext {
        authenticated_user_id: claims.sub.clone(),
        tenant_id: claims.tenant_id.clone(),
        branch_id: claims.branch_id.clone(),
    };
    let db = state.db.lock().await;
    match super::mobile_upload::job_status(&db, &trusted, &id) {
        Ok(Some((job_state, error_code))) => Ok(Json(serde_json::json!({ "state": job_state, "errorCode": error_code }))),
        Ok(None) => Err(StatusCode::NOT_FOUND),
        Err(_) => Err(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

async fn sync_pull_read(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Query(params): Query<PullParams>,
) -> Result<Json<SyncPullResponse>, StatusCode> {
    let mut db = state.db.lock().await;
    let since_id = params.since.unwrap_or(0);

    // Scan a window of changelog rows. `scanned_max` is the highest id we LOOKED AT, which is
    // not the same as the highest id we RETURN once forbidden/invalid rows are filtered out —
    // and that distinction is the whole of §5.
    let filtered = {
        let mut stmt = db
            .prepare(
                // B2-I2 — die Kennung reist mit (`operation_id`, NULL bei historischen Zeilen).
                "SELECT id, table_name, record_id, branch_id, action, data, created_at, operation_id,
                        group_id, group_seq, group_size, group_checksum
                 FROM sync_changelog
                 WHERE tenant_id = ?1 AND id > ?2
                 ORDER BY id ASC LIMIT 1000",
            )
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

        let rows: Vec<SyncChange> = stmt
            .query_map(rusqlite::params![claims.tenant_id, since_id], |row| {
                Ok(SyncChange {
                    id: row.get(0)?,
                    table_name: row.get(1)?,
                    record_id: row.get(2)?,
                    branch_id: row.get(3)?,
                    action: row.get(4)?,
                    data: row.get(5)?,
                    created_at: row.get(6)?,
                    change_id: row.get(7)?,
                    group_id: row.get(8)?,
                    group_seq: row.get(9)?,
                    group_size: row.get(10)?,
                    group_checksum: row.get(11)?,
                })
            })
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .filter_map(|r| r.ok())
            .collect();
        let rows = extend_to_group_end(&db, &claims.tenant_id, rows).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

        filter_forbidden_for_pull(rows, since_id)
    };

    // §8 — durably QUARANTINE every withheld invalid row BEFORE the cursor is allowed to advance
    // past it. Quarantine persistence and the cursor decision are one fate: if this fails, the pull
    // returns 500 and the client's cursor stays put → the same window is re-scanned and re-quarantined
    // (idempotent by change_id). This is what lets `scanned_max` move past a poisoned row without ever
    // delivering it — closing the head-of-line DoS — while never marking it applied.
    {
        let now = chrono::Utc::now().to_rfc3339();
        persist_pull_quarantine(&mut db, &claims.tenant_id, &claims.branch_id, &now, &filtered.to_quarantine)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    }

    // §8 — separated diagnostics, counts only (no raw attacker value ever reaches a log line).
    let q_total = filtered.invalid_identifier_quarantined
        + filtered.unknown_table_quarantined
        + filtered.invalid_field_quarantined
        + filtered.invalid_payload_quarantined;
    if filtered.control_plane_filtered > 0 || q_total > 0 {
        eprintln!(
            "[sync] pull withheld: control_plane_filtered={} invalid_identifier_quarantined={} \
             unknown_table_quarantined={} invalid_field_quarantined={} invalid_payload_quarantined={}",
            filtered.control_plane_filtered,
            filtered.invalid_identifier_quarantined,
            filtered.unknown_table_quarantined,
            filtered.invalid_field_quarantined,
            filtered.invalid_payload_quarantined
        );
    }
    let (delivered, scanned_max) = (filtered.delivered, filtered.scanned_max);

    // SYNC-SAFETY-A1 — das tatsaechliche Ende des Logs, unabhaengig vom betrachteten Fenster.
    // `scanned_max` faellt bei leerem Fenster auf `since` zurueck; daran kann ein Client nicht
    // erkennen, dass er WEITER ist als dieser Server (etwa nach einem halben Restore der
    // Server-DB). Diese Zahl kann er dagegen mit seinem Stand vergleichen.
    let log_head: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(id), 0) FROM sync_changelog WHERE tenant_id = ?1",
            rusqlite::params![claims.tenant_id],
            |r| r.get(0),
        )
        .unwrap_or(scanned_max);

    // §10/§11/§7 — a successful, authenticated legacy pull is legacy activity. After an
    // attestation, an un-enrolled device still pulling means the "everything is enrolled" claim is
    // stale. The marking is persisted BEFORE the response is returned, and a failure to persist it
    // must fail the pull (no successful response while readiness silently survives). Extracted into
    // `record_pull_activity` so exactly this fate-sharing is unit-testable (§7).
    {
        let now = chrono::Utc::now().to_rfc3339();
        record_pull_activity(&mut db, &claims.tenant_id, "branch-main", &now)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    }

    Ok(Json(SyncPullResponse {
        changes: delivered,
        // The cursor is `scanned_max`, not `delivered.last()`. If the only rows in this window
        // were control-plane rows, `delivered` is empty but the cursor still moves — otherwise
        // the client would re-request the same forbidden rows forever.
        last_sync_id: scanned_max,
        // SYNC-SAFETY-A1 — the answer names its server, so the client can tell "same server,
        // new address" from "a different server" before it applies anything.
        server_fingerprint: state.server_fingerprint.clone(),
        log_head,
        stalled_groups: stalled_groups(&db, &claims.tenant_id),
    }))
}

/// B2-G2 — das Fenster (1000) schneidet nie eine Gruppe: endet es in einer Gruppe, kommen ihre übrigen Einträge mit.
/// Gruppen liegen im Log zusammenhängend (eine Transaktion), daher genügen die folgenden Ids derselben Gruppe.
pub fn extend_to_group_end(
    db: &rusqlite::Connection,
    tenant_id: &str,
    mut rows: Vec<SyncChange>,
) -> rusqlite::Result<Vec<SyncChange>> {
    let Some(last) = rows.last() else { return Ok(rows) };
    let (Some(gid), Some(size)) = (last.group_id.clone(), last.group_size) else { return Ok(rows) };
    if size <= 1 || last.group_seq == Some(size) { return Ok(rows); }
    let last_id = last.id;
    let mut stmt = db.prepare(
        "SELECT id, table_name, record_id, branch_id, action, data, created_at, operation_id, group_id, group_seq, group_size, group_checksum
           FROM sync_changelog WHERE tenant_id = ?1 AND group_id = ?2 AND id > ?3 ORDER BY id ASC",
    )?;
    let more = stmt.query_map(rusqlite::params![tenant_id, gid, last_id], |row| {
        Ok(SyncChange {
            id: row.get(0)?, table_name: row.get(1)?, record_id: row.get(2)?, branch_id: row.get(3)?, action: row.get(4)?,
            data: row.get(5)?, created_at: row.get(6)?, change_id: row.get(7)?, group_id: row.get(8)?, group_seq: row.get(9)?,
            group_size: row.get(10)?, group_checksum: row.get(11)?,
        })
    })?;
    for r in more { rows.push(r?); }
    Ok(rows)
}

/// B2-G1 §11.6 — 64 Kleinbuchstaben-Hex (SHA-256).
fn is_group_checksum(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// B2-G1 §11.6 — kanonische Gruppenform v1, Byte für Byte wie `src/core/sync/group-checksum.ts`:
/// `lataif-sync-group-v1\n<group_id>\n<size>\n` und je Position aufsteigend
/// `<seq>\n<change_id>\n<table>\n<record_id>\n<action>\n<Byte-Länge data>\n<data>\n`; SHA-256 hex.
pub fn group_checksum(group_id: &str, size: i64, rows: &[(i64, String, String, String, String, String)]) -> String {
    use sha2::{Digest, Sha256};
    let mut sorted: Vec<&(i64, String, String, String, String, String)> = rows.iter().collect();
    sorted.sort_by_key(|r| r.0);
    let mut h = Sha256::new();
    h.update(format!("lataif-sync-group-v1\n{group_id}\n{size}\n").as_bytes());
    for (seq, cid, t, rec, a, d) in sorted {
        h.update(format!("{seq}\n{cid}\n{t}\n{rec}\n{a}\n{}\n", d.len()).as_bytes());
        h.update(d.as_bytes());
        h.update(b"\n");
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn staged_group_checksum(tx: &rusqlite::Transaction<'_>, tenant_id: &str, gid: &str, size: i64) -> rusqlite::Result<String> {
    let mut stmt = tx.prepare(
        "SELECT group_seq, change_id, table_name, record_id, action, data FROM sync_group_staging
          WHERE tenant_id = ?1 AND group_id = ?2 ORDER BY group_seq",
    )?;
    let rows = stmt
        .query_map(rusqlite::params![tenant_id, gid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(group_checksum(gid, size, &rows))
}

/// B2-G2 — `GROUP_STALLED`: Gruppen, deren Teile seit über 24 h unvollständig im Staging stehen (nie still gelöscht).
pub fn stalled_groups(db: &rusqlite::Connection, tenant_id: &str) -> i64 {
    let cutoff = (chrono::Utc::now() - chrono::Duration::hours(24)).to_rfc3339();
    db.query_row(
        "SELECT COUNT(DISTINCT group_id) FROM sync_group_staging WHERE tenant_id = ?1 AND staged_at < ?2",
        rusqlite::params![tenant_id, cutoff],
        |r| r.get(0),
    )
    .unwrap_or(0)
}

// "Check Item": Produkt per SKU nachschlagen und volle Details (inkl. Foto) zurueckgeben.
// PRIMAER aus der Frontend-DB (lataif.db) `products`-Tabelle lesen — die ist die SSOT
// mit aktuellem, vollstaendigem Bild. Der Sync-Changelog transportiert Bilder unzuverlaessig
// (Bild landet teils nie/veraltet in der gepushten Zeile), daher dient er nur als Fallback.
async fn product_by_sku(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Path(sku): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    // 1) Direkt aus lataif.db (read-only). Liefert immer das aktuelle Bild.
    //
    // MOBILE-I1 — now SCOPED to the caller's tenant/branch (§27) and routed through the shared
    // `product_query`, so a scan returns exactly the object the search returns, gallery photo
    // included. The previous lookup matched a SKU anywhere in the file and could not see the media
    // store at all.
    if let Some(p) = super::product_query::by_sku(
        &state.frontend_db_path,
        &claims.tenant_id,
        &claims.branch_id,
        &sku,
    ) {
        return Ok(Json(p));
    }
    // 2) Fallback: bisheriger Changelog-Lookup in der Sync-Server-DB.
    let db = state.db.lock().await;

    // Neuste Changelog-Zeile mit dieser SKU (gibt record_id + volle Daten).
    let found: Result<(String, String), _> = db
        .prepare(
            "SELECT record_id, data FROM sync_changelog
             WHERE tenant_id = ?1 AND table_name = 'products'
               AND json_extract(data, '$.sku') = ?2
             ORDER BY id DESC LIMIT 1",
        )
        .and_then(|mut stmt| {
            stmt.query_row(rusqlite::params![claims.tenant_id, sku], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
        });
    let (record_id, data) = found.map_err(|_| StatusCode::NOT_FOUND)?;

    // Wurde das Produkt seither geloescht? (neuste Aktion fuer die record_id pruefen)
    let latest_action: Result<String, _> = db
        .prepare(
            "SELECT action FROM sync_changelog
             WHERE tenant_id = ?1 AND table_name = 'products' AND record_id = ?2
             ORDER BY id DESC LIMIT 1",
        )
        .and_then(|mut stmt| {
            stmt.query_row(rusqlite::params![claims.tenant_id, record_id], |row| {
                row.get(0)
            })
        });
    if latest_action.unwrap_or_default() == "delete" {
        return Err(StatusCode::NOT_FOUND);
    }

    let mut product: serde_json::Value =
        serde_json::from_str(&data).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // Kategorie-Name aufloesen (fuer die Anzeige).
    if let Some(cat_id) = product
        .get("category_id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
    {
        let cat_name: Result<String, _> = db
            .prepare(
                "SELECT json_extract(data, '$.name') FROM sync_changelog
                 WHERE tenant_id = ?1 AND table_name = 'categories' AND record_id = ?2
                 ORDER BY id DESC LIMIT 1",
            )
            .and_then(|mut stmt| {
                stmt.query_row(rusqlite::params![claims.tenant_id, cat_id], |row| {
                    row.get(0)
                })
            });
        if let Ok(name) = cat_name {
            product["category_name"] = serde_json::Value::String(name);
        }
    }

    Ok(Json(product))
}

// MOBILE-I1 — the tolerant numeric-column reader moved to `product_query`, next to the only
// queries that use it, so the product JSON has exactly one place that decides how a price-shaped
// column becomes a number.

// ════════════════════════════════════════════════════════════════════════════
// MOBILE-I1 — Check Item search, gallery media, and stock checking.
//
// Scope on every one of these comes from the VERIFIED JWT (`claims.tenant_id` / `claims.branch_id`),
// never from the request. A client cannot name another tenant's product, because the id it sends is
// only ever used inside a query already bound to its own scope.
// ════════════════════════════════════════════════════════════════════════════

/// Reload one product by id — the same JSON shape `by-sku` returns (§32).
async fn product_by_id(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    super::product_query::by_id(&state.frontend_db_path, &claims.tenant_id, &claims.branch_id, &id)
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}

#[derive(Deserialize)]
struct SearchParams {
    q: Option<String>,
    limit: Option<u32>,
}

/// Relevance-ordered search over SKU, serial, reference, model, brand, name, description and notes.
///
/// An empty or blank term returns an empty list rather than the whole branch: "show me everything"
/// is not what a person typing into a search box on a phone means, and it is the one query that
/// would make this route expensive.
async fn products_search(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Query(params): Query<SearchParams>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let term = params.q.unwrap_or_default();
    let limit = params.limit.unwrap_or(20);
    let hits = super::product_query::search(
        &state.frontend_db_path,
        &claims.tenant_id,
        &claims.branch_id,
        &term,
        limit,
    );
    Ok(Json(serde_json::json!({ "results": hits, "count": hits.len() })))
}

#[derive(Deserialize)]
struct MediaParams {
    key: String,
}

/// Serve ONE stored image by its storage key.
///
/// Two independent gates, because this route hands out file bytes over the LAN:
///   1. the key must be structurally a storage key (`<scope>/<2 hex>/<64 hex>.<ext>`), which makes
///      traversal unrepresentable rather than filtered, and
///   2. the key must exist in `media_blob_generations` as an available generation for the caller's
///      tenant — so even a well-formed key for a file that is not a known blob is refused.
async fn media_blob(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Query(params): Query<MediaParams>,
) -> Result<axum::response::Response, StatusCode> {
    use axum::response::IntoResponse;

    // MEDIA-S1 — the key must be readable BY THIS CALLER: tenant, branch, owner and class decide
    // (`media_read_grant`), not the mere knowledge of a key. Every refusal looks the same (404).
    let Some(grant) = super::product_query::media_read_grant(
        &state.frontend_db_path, &claims.tenant_id, &claims.branch_id, &claims.role, &params.key,
    ) else {
        return Err(StatusCode::NOT_FOUND);
    };
    // DATA-ROOT-I1 — from the resolved root, not re-derived from a DB path.
    let media_root = state.data_root.media_root();
    let path = super::product_query::media_path_for_key(&media_root, &params.key)
        .ok_or(StatusCode::BAD_REQUEST)?;
    let bytes = super::product_query::read_granted_media(&path, &grant).ok_or(StatusCode::NOT_FOUND)?;
    let ct = crate::media::storage::stored_kind(&grant.ext).map(|k| k.mime).ok_or(StatusCode::NOT_FOUND)?;
    Ok((
        StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, ct),
            // The bytes are content-addressed: a given key never changes contents, so it may be
            // cached hard. This is what keeps a hit list of thumbnails cheap on a phone.
            (axum::http::header::CACHE_CONTROL, "private, max-age=31536000, immutable"),
        ],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
struct StockCheckRequest {
    product_id: String,
    status: String,
    notes: Option<String>,
    request_id: Option<String>,
}

/// Record one stock check from the mobile surface.
///
/// Everything identifying comes from the token: tenant, branch and the user id. The body may only
/// say WHICH product and WHAT was observed.
async fn stock_check_create(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), StatusCode> {
    if !state.primary_state.may_write_sync() {
        return Err(StatusCode::FORBIDDEN);
    }
    if !is_json_content_type(&headers) {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let raw = std::str::from_utf8(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let req: StockCheckRequest = serde_json::from_str(raw).map_err(|_| StatusCode::BAD_REQUEST)?;

    let Some(status) = super::stock_check::StockStatus::parse(req.status.trim()) else {
        return Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({
                "error": super::stock_check::StockCheckError::InvalidStatus.code()
            })),
        ));
    };

    let db = state.db.lock().await;
    let now = chrono::Utc::now().to_rfc3339();
    let check_id = uuid::Uuid::new_v4().to_string();
    let name = user_display_name(&db, &claims.sub);

    let result = super::stock_check::record(
        &db,
        &state.frontend_db_path,
        super::stock_check::NewStockCheck {
            tenant_id: &claims.tenant_id,
            branch_id: &claims.branch_id,
            product_id: req.product_id.trim(),
            status,
            notes: req.notes.as_deref(),
            checked_by: Some(&claims.sub),
            checked_by_name: name.as_deref(),
            source: super::stock_check::StockCheckSource::Mobile,
            request_id: req.request_id.as_deref(),
        },
        check_id,
        &now,
    );

    match result {
        Ok(check) => Ok((StatusCode::OK, Json(serde_json::json!({ "check": check })))),
        Err(e) => {
            let code = match e {
                super::stock_check::StockCheckError::ProductNotFound => StatusCode::NOT_FOUND,
                super::stock_check::StockCheckError::Db(_) => StatusCode::INTERNAL_SERVER_ERROR,
                _ => StatusCode::UNPROCESSABLE_ENTITY,
            };
            Ok((code, Json(serde_json::json!({ "error": e.code() }))))
        }
    }
}

#[derive(Deserialize)]
struct StockCheckListParams {
    product_id: String,
    limit: Option<u32>,
}

/// History for one product, newest first, plus the derived latest verdict.
async fn stock_check_list(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    Query(params): Query<StockCheckListParams>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let db = state.db.lock().await;
    let limit = params.limit.unwrap_or(20).clamp(1, 100);
    let checks = super::stock_check::history(
        &db,
        &claims.tenant_id,
        &claims.branch_id,
        params.product_id.trim(),
        limit,
    )
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let latest = checks.first().cloned();
    Ok(Json(serde_json::json!({ "checks": checks, "latest": latest })))
}

/// MOBILE-I1C §1–§3 — identify a photo for the mobile capture form.
///
/// Scope comes from the token; the body may only carry a category and image bytes. The answer is
/// filtered to the shared allow-list before it is returned, so a price or quantity the model
/// volunteered never reaches the phone at all — not merely "is ignored by the form".
async fn ai_identify_route(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), StatusCode> {
    if claims.role.trim().is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    if !is_json_content_type(&headers) {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let raw = std::str::from_utf8(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let req: super::ai_route::AiIdentifyRequest =
        serde_json::from_str(raw).map_err(|_| StatusCode::BAD_REQUEST)?;

    // DATA-ROOT-I1 — the key file lives in the resolved data root.
    let app_dir = state.data_root.path();

    match super::ai_route::identify(app_dir, &req).await {
        Ok(result) => Ok((StatusCode::OK, Json(serde_json::json!({ "result": result })))),
        Err(e) => {
            let status = StatusCode::from_u16(e.status()).unwrap_or(StatusCode::BAD_REQUEST);
            Ok((status, Json(serde_json::json!({ "error": e.code() }))))
        }
    }
}

/// POST-PARITY R7B PP-3 — whether this Primary can identify at all, asked by a client BEFORE it
/// sends a photo (the button then says so instead of failing after the click).
///
/// Same JWT layer as `/ai/identify`. The answer is one boolean: the key is read from the data root
/// exactly as the identify route reads it, dropped immediately, and never returned or logged.
async fn ai_status_route(
    State(state): State<Arc<AppState>>,
    Extension(claims): Extension<Claims>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if claims.role.trim().is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    let ready = super::ai_route::key_present(state.data_root.path());
    Ok(Json(serde_json::json!({ "identify": ready })))
}

/// Best-effort display name for the person who recorded a check. Absent is fine — the check is
/// still valid and still attributed by `checked_by`; only the label is missing.
fn user_display_name(db: &rusqlite::Connection, user_id: &str) -> Option<String> {
    db.query_row(
        "SELECT name FROM users WHERE id = ?1",
        rusqlite::params![user_id],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
}

#[cfg(test)]
mod legacy_push_tests {
    use super::*;
    use rusqlite::Connection;

    /// CENTRAL-C4 FINAL — jede geschuetzte Anfrage schlaegt ihren Absender jetzt im HEUTIGEN
    /// Zustand nach (`reauthorize`), genau wie die Anmeldung es tut. Der Testfundus braucht
    /// deshalb dieselben Zeilen, die jede echte Sync-Datenbank ohnehin hat (`sync::db` legt
    /// `users`/`user_branches` an und seedet einen Eigentuemer). Ohne sie waere JEDE Anfrage
    /// zu Recht 401 — und die Tests wuerden etwas anderes messen, als sie behaupten.
    fn seed_principal(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, tenant_id TEXT, email TEXT,
                 password_hash TEXT, name TEXT, active INTEGER, created_at TEXT, updated_at TEXT);
             CREATE TABLE IF NOT EXISTS user_branches (user_id TEXT, branch_id TEXT, role TEXT,
                 is_default INTEGER, created_at TEXT);
             INSERT OR IGNORE INTO users (id, tenant_id, email, password_hash, name, active, created_at, updated_at)
                 VALUES ('u','tenant-1','u@test','x','U',1,'t','t');
             INSERT OR IGNORE INTO user_branches (user_id, branch_id, role, is_default, created_at)
                 VALUES ('u','branch-main','owner',1,'t');
             CREATE TABLE IF NOT EXISTS server_credentials (user_id TEXT PRIMARY KEY, credential_state TEXT NOT NULL,
                 password_changed_at TEXT, provisioned_at TEXT, provisioned_by TEXT, classified_reason TEXT,
                 created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             INSERT OR IGNORE INTO server_credentials (user_id, credential_state, password_changed_at, created_at, updated_at)
                 VALUES ('u','active','t','t','t');",
        )
        .unwrap();
    }

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            // Kept deliberately minimal — WITHOUT the three v0001 protocol columns — so that
            // `legacy_push_writes_no_protocol_fields` can add and test them itself.
            "CREATE TABLE sync_changelog (
                id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL,
                branch_id TEXT NOT NULL, table_name TEXT NOT NULL, record_id TEXT NOT NULL,
                action TEXT NOT NULL, data TEXT NOT NULL, user_id TEXT, created_at TEXT NOT NULL
            );
            -- M6-B2DE1: apply_legacy_push_batch now marks legacy activity in-transaction, and
            -- that reads sync_cutover_state. `foreign_keys` is OFF on a bare connection, so the
            -- table's FK targets need not exist; with no attestation row present it is a pure
            -- read that no-ops, leaving the changelog semantics these tests check untouched.
            CREATE TABLE sync_cutover_state (
                tenant_id TEXT NOT NULL, branch_id TEXT NOT NULL, state TEXT NOT NULL,
                inventory_revision INTEGER NOT NULL DEFAULT 1, current_attestation_id TEXT,
                protocol_v4_write_path_ready INTEGER NOT NULL DEFAULT 0,
                legacy_activity_after_attestation INTEGER NOT NULL DEFAULT 0,
                last_legacy_activity_at TEXT, blocked_reason TEXT,
                updated_at TEXT NOT NULL, updated_by TEXT,
                PRIMARY KEY (tenant_id, branch_id)
            );",
        )
        .unwrap();
        seed_principal(&conn);
        conn
    }

    fn change(record_id: &str) -> SyncPushChange {
        change_on("products", record_id, "update")
    }

    fn change_on(table: &str, record_id: &str, action: &str) -> SyncPushChange {
        SyncPushChange {
            change_id: None,
            table_name: table.into(),
            record_id: record_id.into(),
            action: action.into(),
            data: format!("{{\"id\":\"{record_id}\"}}"), group_id: None, group_seq: None, group_size: None, group_checksum: None
        }
    }

    fn is_forbidden_err(r: &Result<usize, PushBatchError>) -> bool {
        matches!(r, Err(PushBatchError::ControlPlaneForbidden(_)))
    }

    fn rows(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM sync_changelog", [], |r| r.get(0))
            .unwrap()
    }

    /// Controlled, deterministic DB failure for exactly one record id — stands in
    /// for any mid-batch INSERT error (disk, constraint, corruption).
    fn fail_on(conn: &Connection, record_id: &str) {
        conn.execute_batch(&format!(
            "CREATE TRIGGER boom BEFORE INSERT ON sync_changelog
             WHEN NEW.record_id = '{record_id}'
             BEGIN SELECT RAISE(ABORT, 'controlled test failure'); END;"
        ))
        .unwrap();
    }

    fn push(conn: &mut Connection, changes: &[SyncPushChange]) -> Result<usize, PushBatchError> {
        apply_legacy_push_batch(conn, "tenant-1", "branch-main", "self-desktop", "2026-07-16", changes)
    }

    // ── A: 3 valid changes → all 3 committed ────────────────────────────────
    #[test]
    fn a_all_valid_changes_commit() {
        let mut conn = db();
        let n = push(&mut conn, &[change("p1"), change("p2"), change("p3")]).unwrap();
        assert_eq!(n, 3);
        assert_eq!(rows(&conn), 3);
    }

    // ── B: change 2 fails → 0 committed (the actual M6-B1 fix) ──────────────
    #[test]
    fn b_failure_in_the_middle_commits_nothing() {
        let mut conn = db();
        fail_on(&conn, "p2");
        let err = push(&mut conn, &[change("p1"), change("p2"), change("p3")]);
        assert!(err.is_err(), "batch must fail");
        assert_eq!(
            rows(&conn),
            0,
            "no partial commit: change 1 must NOT survive a failure at change 2"
        );
    }

    // ── C: retry after a failed batch → committed exactly once ─────────────
    #[test]
    fn c_retry_after_failure_commits_exactly_once() {
        let mut conn = db();
        fail_on(&conn, "p2");
        assert!(push(&mut conn, &[change("p1"), change("p2"), change("p3")]).is_err());
        assert_eq!(rows(&conn), 0);

        // Client re-pushes the identical batch (it never marked synced=1).
        // Failure cause removed → full batch lands, and p1 is NOT duplicated.
        conn.execute_batch("DROP TRIGGER boom;").unwrap();
        let n = push(&mut conn, &[change("p1"), change("p2"), change("p3")]).unwrap();
        assert_eq!(n, 3);
        assert_eq!(rows(&conn), 3, "exactly one full commit, no duplicate of change 1");
        let p1: i64 = conn
            .query_row("SELECT COUNT(*) FROM sync_changelog WHERE record_id='p1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(p1, 1);
    }

    // ── D: stored content + row shape identical to the legacy semantics ─────
    #[test]
    fn d_successful_legacy_payload_is_stored_exactly_as_before() {
        let mut conn = db();
        push(&mut conn, &[change("p1")]).unwrap();
        let (tenant, branch, table, record, action, data, user, created): (
            String, String, String, String, String, String, String, String,
        ) = conn
            .query_row(
                "SELECT tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at
                 FROM sync_changelog WHERE id=1",
                [],
                |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
                },
            )
            .unwrap();
        assert_eq!(
            (tenant.as_str(), branch.as_str(), table.as_str(), record.as_str()),
            ("tenant-1", "branch-main", "products", "p1")
        );
        assert_eq!(action, "update");
        assert_eq!(data, "{\"id\":\"p1\"}", "payload stored verbatim — no filtering");
        assert_eq!(user, "self-desktop", "writer still taken from the JWT subject");
        assert_eq!(created, "2026-07-16");
    }

    // ── Empty batch stays a no-op (unchanged legacy behaviour) ─────────────
    #[test]
    fn empty_batch_is_a_noop() {
        let mut conn = db();
        assert_eq!(push(&mut conn, &[]).unwrap(), 0);
        assert_eq!(rows(&conn), 0);
    }

    // ── W4: Write-Surface-Nachweis am QUELLTEXT ──────────────────────────────
    //
    // Der Anspruch ist nicht "sync_push hat ein Gate", sondern: es gibt KEINE zweite
    // mutierende Flaeche, die daran vorbei schreibt. Deshalb wird die Routenmenge und die
    // Menge der Schreibzugriffe geprueft, nicht nur ein Handler.
    #[test]
    fn w4_every_mutating_route_is_gated() {
        let src = include_str!("routes.rs");
        let code: String = src
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        let prod = &code[..code.find("#[cfg(test)]").unwrap_or(code.len())];

        // 1. Die unauthentifizierte Registerroute existiert nicht mehr.
        assert!(!prod.contains("register_tenant"), "W1/W2/W3: /auth/register muss entfernt sein");

        // 2. Welche Routen gibt es ueberhaupt?
        let routes: Vec<&str> = prod
            .match_indices(".route(\"")
            .map(|(i, _)| {
                let rest = &prod[i + 8..];
                &rest[..rest.find('"').unwrap()]
            })
            .collect();
        assert_eq!(
            routes,
            // MOBILE-04B2A8-I1 — `/mobile/upload` added: same protected group as /sync/push (JWT auth
            // route_layer + the 50 MB body limit), plus a fail-closed primary-write gate and role check
            // in the handler. Additive; the mode matrix / gate for every other route is unchanged.
            //
            // MOBILE-I1 — five more, all inside the same JWT-protected group:
            //   • /products/by-id/{id}, /products/search, /media  — READ ONLY. They open the business
            //     database with SQLITE_OPEN_READ_ONLY (product_query), so they cannot write even by
            //     mistake, and their scope comes from the verified claims, not the request.
            //   • /stock-checks GET  — read only, server DB.
            //   • /stock-checks POST — the ONE new write surface. It does NOT touch business data:
            //     it appends to `stock_checks`, a local control-plane table that sync_policy denies
            //     (never pushed, never pulled). It is gated the same way /mobile/upload is
            //     (`may_write_sync()` + JWT), and the INSERT itself lives in `stock_check::record`,
            //     which proves the product exists in the caller's scope before writing and has no
            //     code path to `products`. See the writer scan below: nothing in THIS file writes.
            vec![
                "/sync/push", "/sync/pull", "/me",
                "/products/by-sku/{sku}", "/products/by-id/{id}", "/products/search",
                "/media", "/stock-checks",
                // MOBILE-I1C — /ai/identify: a WRITE-shaped POST that writes nothing. It reads the
                // OpenAI key on this machine, calls one compile-time-constant endpoint and returns a
                // filtered patch; it touches no database and no file. The client may send image
                // bytes, never a path or a URL, so it cannot be turned into a fetch primitive.
                "/ai/identify",
                // POST-PARITY R7B PP-3 — /ai/status: GET, READ ONLY. It answers one boolean (is a
                // key present in this data root?) and touches no database and no file beyond reading
                // the key file the identify route reads anyway. Nothing to gate.
                "/ai/status",
                "/mobile/upload",
                // MOBILE-GALLERY-CONFLICT — /mobile/upload/{id}: GET, READ ONLY. Zustand + Fehlercode EINES
                // eigenen Auftrags (Scope Mandant/Filiale/Benutzer aus dem JWT, fremd = 404). Er liest die
                // Inbox mit einem einzigen SELECT (`mobile_upload::job_status`) und schreibt nichts — W5 prueft
                // den Handler; hinter demselben `may_write_sync()`-Riegel wie das Hochladen.
                "/mobile/upload/{id}",
                // CENTRAL-C3C — /staging/media: die zweite Stelle, an der Bytes hereinkommen, und
                // die einzige, die NICHTS entscheidet. Sie liegt in derselben JWT-geschuetzten
                // Gruppe, hinter demselben `may_write_sync()`-Riegel wie /mobile/upload — und sie
                // faellt bewusst NICHT unter die Schreibflaechen-Pruefung unten, weil sie keine
                // Datenbank anfasst: kein INSERT, kein UPDATE, kein DELETE, keine Verbindung. Sie
                // legt eine Datei unter dem SHA-256 ihres Inhalts ab, mehr nicht. Ein Produkt
                // entsteht daraus erst durch `products.create` ueber /command — also durch
                // dieselbe Maschine wie jede andere Fernbuchung.
                "/staging/media",
                // „Clarify now": dieselbe geschuetzte Gruppe wie /command. Liest den Nachweis mit einer
                // read-only-Verbindung (`command_status_lookup`), nur die Vorgaenge des Absenders; fuehrt
                // nichts aus und schreibt nichts. Unten gemessen: `command_status_route_needs_a_login`.
                "/command", "/command/status", "/auth/login", "/health",
            ],
            "Routenmenge geaendert — Modusmatrix und Gate neu bewerten"
        );

        // 3. Jeder Schreibzugriff im Produktivcode geht entweder in sync_changelog (Business-Daten,
        //    also durch apply_legacy_push_batch hinter dem Gate) ODER in sync_change_quarantine
        //    (M6-B3A §8: internes Quarantaene-Bookkeeping auf dem authentifizierten Pull-Pfad — keine
        //    Business-Daten, nur redigierte Hashes). Keine dritte, ungegatete Schreibflaeche.
        let writers: Vec<&str> = ["INSERT INTO", "UPDATE ", "DELETE FROM"]
            .iter()
            .flat_map(|kw| prod.match_indices(kw).map(|(i, _)| &prod[i..(i + 40).min(prod.len())]))
            .collect();
        for w in &writers {
            assert!(
                // B2-G2 — sync_group_staging: Teile einer unvollständigen Gruppe, nur aus apply_legacy_push_batch (hinter dem Gate).
                w.contains("sync_changelog") || w.contains("sync_change_quarantine") || w.contains("sync_group_staging"),
                "unerwartete Schreibflaeche im Produktivcode: {w:?} — muss changelog (Gate) oder quarantine (B3A) sein"
            );
        }
        assert!(!writers.is_empty(), "Sanity: der Scanner sieht ueberhaupt Schreibzugriffe");
        assert!(prod.contains("may_write_sync()"), "sync_push muss das zentrale Gate aufrufen");
    }

    // ── W5: Lesepfade veraendern die DB nicht ────────────────────────────────
    #[test]
    fn w5_read_routes_do_not_write() {
        // Production code only — the same cut W4 makes. Without it the window for the LAST
        // production handler runs on until the next top-level `fn` anywhere in the file, which is
        // inside this test module, and the scan then measures test fixtures instead of the handler.
        let full = include_str!("routes.rs");
        let src = &full[..full.find("#[cfg(test)]").unwrap_or(full.len())];
        // MOBILE-I1 — the four new read handlers are held to the same standard. `media_blob` reads
        // file bytes, `products_search` / `product_by_id` read the business DB read-only, and
        // `stock_check_list` only queries history.
        for handler in [
            "async fn sync_pull",
            "async fn get_me",
            "async fn product_by_sku",
            "async fn product_by_id",
            "async fn products_search",
            "async fn media_blob",
            "async fn stock_check_list",
            "async fn mobile_upload_status",
            "async fn health",
        ] {
            let start = src.find(handler).unwrap_or_else(|| panic!("{handler} nicht gefunden"));
            // Bis zur NAECHSTEN Top-Level-Funktion, nicht ueber ein festes Zeichenfenster —
            // sonst laeuft der Scan in den Nachbarcode und misst das Falsche.
            let rest = &src[start + handler.len()..];
            let end = ["\nasync fn ", "\nfn ", "\npub fn ", "\npub async fn "]
                .iter()
                .filter_map(|m| rest.find(m))
                .min()
                .map(|i| start + handler.len() + i)
                .unwrap_or(src.len());
            let body = &src[start..end];
            for kw in ["INSERT INTO", "UPDATE ", "DELETE FROM"] {
                assert!(!body.contains(kw), "{handler} darf nicht schreiben (fand {kw})");
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B2DE1 §13 — control-plane isolation, PUSH side (S1–S8).
    // ═══════════════════════════════════════════════════════════════════════

    // ── S1–S6: a legacy push touching any control-plane table → whole batch refused
    #[test]
    fn s1_to_s6_control_plane_push_rejects_the_whole_batch() {
        for table in [
            "enrolled_devices",      // S1
            "device_certificates",   // S2
            "device_revocations",    // S3
            "sync_cutover_state",    // S4
            "tenant_trust_roots",    // S5
            "root_custody",          // S6
        ] {
            let mut conn = db();
            let r = push(&mut conn, &[change_on(table, "x", "update")]);
            assert!(is_forbidden_err(&r), "{table}: must be refused");
            assert_eq!(rows(&conn), 0, "{table}: no changelog row written");
        }
    }

    // ── the rejection names the offending table (for diagnostics) ────────────
    #[test]
    fn the_forbidden_error_carries_the_table_name() {
        let mut conn = db();
        let r = push(&mut conn, &[change_on("enrolled_devices", "d1", "insert")]);
        match r {
            Err(PushBatchError::ControlPlaneForbidden(table)) => {
                assert_eq!(table, "enrolled_devices", "the error names which table was refused");
            }
            other => panic!("expected ControlPlaneForbidden, got {other:?}"),
        }
        // And a DB error is a distinct, debuggable variant — not collapsed into the policy one.
        fail_on(&conn, "p1");
        let db_err = push(&mut conn, &[change("p1")]);
        assert!(matches!(db_err, Err(PushBatchError::Db(_))), "a real DB failure stays Db(_)");
        assert!(format!("{db_err:?}").contains("Db"), "the underlying error is preserved for logs");
    }

    // ── S7: a mixed business + control-plane batch writes NOTHING ────────────
    #[test]
    fn s7_mixed_batch_writes_nothing() {
        let mut conn = db();
        // A perfectly good business change FOLLOWED by a forbidden one. All-or-nothing means
        // the good one must not survive either — a single poisoned row rejects the batch.
        let r = push(
            &mut conn,
            &[change("p1"), change_on("enrolled_devices", "d1", "insert"), change("p2")],
        );
        assert!(is_forbidden_err(&r), "S7: mixed batch must be refused");
        assert_eq!(rows(&conn), 0, "S7: not even the business row before the bad one survives");
    }

    // ── S8: a normal business batch is unaffected ────────────────────────────
    #[test]
    fn s8_business_batch_still_succeeds() {
        let mut conn = db();
        let n = push(&mut conn, &[change("p1"), change("p2")]).unwrap();
        assert_eq!(n, 2, "S8: business tables keep flowing — no certificate requirement, no blackout");
        assert_eq!(rows(&conn), 2);
    }

    // ── S12: a DELETE on a control-plane table is blocked too ────────────────
    #[test]
    fn s12_control_plane_delete_is_also_blocked() {
        let mut conn = db();
        let r = push(&mut conn, &[change_on("users", "u1", "delete")]);
        assert!(is_forbidden_err(&r), "S12: delete on a control-plane table is refused, like insert/update");
        assert_eq!(rows(&conn), 0);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B2DE1 §13 — control-plane isolation, PULL side (S9–S10).
    // ═══════════════════════════════════════════════════════════════════════

    fn pull_row(id: i64, table: &str) -> SyncChange {
        SyncChange {
            id,
            table_name: table.into(),
            record_id: format!("r{id}"),
            branch_id: "branch-main".into(),
            action: "update".into(),
            data: "{}".into(),
            created_at: "n".into(),
            change_id: None, group_id: None, group_seq: None, group_size: None, group_checksum: None
        }
    }

    // ── S9: a control-plane row already in the changelog is NOT delivered ────
    #[test]
    fn s9_control_plane_rows_are_never_delivered() {
        // A window that mixes business and a leaked control-plane row (id 2).
        let scanned = vec![
            pull_row(1, "products"),
            pull_row(2, "enrolled_devices"),
            pull_row(3, "invoices"),
        ];
        let f = filter_forbidden_for_pull(scanned, 0);
        assert_eq!(f.delivered.len(), 2, "the control-plane row is withheld");
        assert!(f.delivered.iter().all(|c| c.table_name != "enrolled_devices"));
        assert!(f.delivered.iter().any(|c| c.table_name == "products"));
        assert!(f.delivered.iter().any(|c| c.table_name == "invoices"));
        // ── S10: …and the cursor still advances past it (id 3), no head-of-line block.
        assert_eq!(f.scanned_max, 3, "S10: cursor advances past the withheld row, not stuck at it");
        // §4 — the diagnostics separate the two withholding reasons.
        assert_eq!(f.control_plane_filtered, 1, "the enrolled_devices row is control-plane");
        assert_eq!(f.invalid_identifier_quarantined, 0);
    }

    // ── S10: a window of ONLY control-plane rows delivers nothing but advances ─
    #[test]
    fn s10_all_forbidden_window_still_advances_the_cursor() {
        let scanned = vec![pull_row(5, "root_custody"), pull_row(6, "device_certificates")];
        let f = filter_forbidden_for_pull(scanned, 4);
        assert!(f.delivered.is_empty(), "nothing deliverable…");
        assert_eq!(f.scanned_max, 6, "…but the cursor moves to 6, so the client never re-requests them");
        assert_eq!(f.control_plane_filtered, 2);
    }

    // ── an empty window leaves the cursor where it was ───────────────────────
    #[test]
    fn empty_pull_window_keeps_the_cursor() {
        let f = filter_forbidden_for_pull(vec![], 42);
        assert!(f.delivered.is_empty());
        assert_eq!(f.scanned_max, 42, "no rows scanned → cursor unchanged");
    }

    // ── S11/S12: the CLIENT apply guard blocks all three actions on control-plane
    //
    // The client guard lives in `apply-change.ts` (M6-B2DE4 §5). This is a SECONDARY structural
    // check — the PRIMARY proof is the behavioral gate `test/m6b2de4/*.test.ts`, which drives the
    // real `applySyncChange` against a real sql.js database. Here we only confirm the guard is
    // POSITIONED before every apply branch.
    #[test]
    fn s11_s12_client_guard_precedes_every_apply_action() {
        let ts = include_str!("../../../src/core/sync/apply-change.ts");
        let guard = ts
            .find("classifySyncTable(change.table_name)")
            .expect("the client apply guard must exist");
        let upsert = ts.find("applyUpsert(db, change.table_name").expect("applyUpsert call");
        let delete = ts.find("DELETE FROM ${change.table_name}").expect("delete path");
        // Find the guard INSIDE applyChange, then assert both the upsert and the delete come
        // after it — so a control-plane row is refused before any of the three can run.
        assert!(guard < upsert, "guard must precede the insert/update path");
        assert!(guard < delete, "guard must precede the delete path");
        // …and it throws (fail-closed), not merely skips.
        let after = &ts[guard..upsert];
        assert!(after.contains("throw new SyncPoisonError"), "the guard must throw, not silently skip");
        assert!(
            after.contains("SYNC_CONTROL_PLANE_TABLE_FORBIDDEN"),
            "and it must carry the stable error code"
        );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B2DE2 §3 — EXHAUSTIVE, table-driven. Not six sample tables: every
    // forbidden table (all 16 control-plane + all 4 internal) driven through
    // push and pull. A denylist tested on a remembered subset has holes.
    // ═══════════════════════════════════════════════════════════════════════

    fn all_forbidden_tables() -> Vec<&'static str> {
        crate::sync::sync_policy::CONTROL_PLANE_TABLES
            .iter()
            .chain(crate::sync::sync_policy::INTERNAL_TABLES.iter())
            .copied()
            .collect()
    }

    // ── every forbidden table is refused by push, alone and inside a mixed batch ──
    #[test]
    fn every_forbidden_table_is_rejected_by_push() {
        let forbidden = all_forbidden_tables();
        assert_eq!(
            forbidden.len(),
            // MOBILE-I1 — +1: v0019 `stock_checks`, local-only like the rest of this list.
            // v0.8.76 — +1: v0020 `mobile_upload_retry`, the inbox's retry state (internal like the claim).
            // B2-G2 — +1: v0022 `sync_group_staging`, parts of incomplete change groups (internal).
            36,
            "control-plane + internal forbidden tables (incl. sync_change_quarantine, the v0010 CAS \
             tables, the v0011 operation-protocol changelog/audit sinks, the v0012/v0013 mobile-upload \
             inbox + claim tables, the v0014 mobile_runtime_scope binding, the v0015 \
             mobile_runtime_scope_audit sink, the v0016 backup_location_config, and the v0017 \
             backup_retention_config — a client can never push to them)"
        );
        for table in forbidden {
            let mut conn = db();
            let r = push(&mut conn, &[change_on(table, "x", "update")]);
            assert!(is_forbidden_err(&r), "{table}: a push touching it must be refused");
            assert_eq!(rows(&conn), 0, "{table}: no changelog row written");

            // …and a business change either side of it does not survive: all-or-nothing.
            let mut conn2 = db();
            let r2 =
                push(&mut conn2, &[change("ok1"), change_on(table, "x", "delete"), change("ok2")]);
            assert!(is_forbidden_err(&r2), "{table}: mixed batch refused");
            assert_eq!(rows(&conn2), 0, "{table}: the surrounding business rows do not survive");
        }
    }

    // ── every forbidden table is withheld by pull; the cursor still advances past it ──
    #[test]
    fn every_forbidden_table_is_withheld_by_pull() {
        for table in all_forbidden_tables() {
            let scanned =
                vec![pull_row(1, "products"), pull_row(2, table), pull_row(3, "invoices")];
            let f = filter_forbidden_for_pull(scanned, 0);
            assert!(f.delivered.iter().all(|c| c.table_name != table), "{table}: withheld from pull");
            assert_eq!(f.delivered.len(), 2, "{table}: the two business rows still flow");
            assert_eq!(f.scanned_max, 3, "{table}: cursor advances past the withheld row (no HOL block)");
            // Every forbidden table is a canonical control-plane/internal name → control-plane count.
            assert_eq!(f.control_plane_filtered, 1, "{table}: counted as control-plane");
            assert_eq!(f.invalid_identifier_quarantined, 0);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B2DE3 §3 — dynamic identifier safety. A non-canonical table_name is
    // refused at push (defence in depth), and the CLIENT gates every identifier
    // before it can reach SQL.
    // ═══════════════════════════════════════════════════════════════════════

    // ── a non-canonical table_name is refused by push (400), a clean one flows ──
    #[test]
    fn non_canonical_table_name_is_rejected_by_push() {
        let mut attacks: Vec<String> = [
            "Products",                    // uppercase — SQLite folds case, our canonical form does not
            "1table",                      // leading digit
            "_hidden",                     // leading underscore
            "foo bar",                     // space
            "foo\"; DROP TABLE users; --", // the classic identifier break-out
            "foo;bar",                     // statement separator
            "foo-bar",                     // hyphen
            "",                            // empty
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        attacks.push("a".repeat(65)); // oversized

        for bad in &attacks {
            let mut conn = db();
            let r = push(&mut conn, &[change_on(bad, "x", "update")]);
            assert!(
                matches!(r, Err(PushBatchError::InvalidIdentifier(_))),
                "{bad:?}: must be refused as a non-canonical identifier"
            );
            assert_eq!(rows(&conn), 0, "{bad:?}: no changelog row written");
        }
        // M6-B3A §4 — a canonical but UNKNOWN business table is now REFUSED (SYNC_TABLE_NOT_ALLOWED).
        // This is the M6_FULL_BUSINESS_TABLE_ALLOWLIST_OPEN boundary, now CLOSED: the gate is the
        // manifest allowlist, not merely a charset.
        let mut conn = db();
        let r = push(&mut conn, &[change_on("some_new_table", "x", "update")]);
        assert!(
            matches!(r, Err(PushBatchError::TableNotAllowed(_))),
            "an unknown but canonical table is now refused as not-allowed — got {r:?}"
        );
        assert_eq!(rows(&conn), 0, "no changelog row for a non-allow-listed table");
    }

    // ── the CLIENT apply gates every identifier BEFORE building any SQL ──────
    //
    // The apply path lives in TypeScript; here we prove the gates are POSITIONED to run before
    // the string-building sinks — the table gate before applyUpsert and the DELETE, the column
    // gate before the SET/INSERT construction inside applyUpsert.
    #[test]
    fn client_apply_gates_identifiers_before_building_sql() {
        // Secondary structural check; the PRIMARY proof is the behavioral gate in
        // `test/m6b2de4/*.test.ts`. Reads `apply-change.ts` where the dispatcher now lives.
        let ts = include_str!("../../../src/core/sync/apply-change.ts");

        let table_gate = ts
            .find("assertSyncIdentifier('table', change.table_name)")
            .expect("the dispatcher table gate must exist");
        let upsert = ts.find("applyUpsert(db, change.table_name").expect("applyUpsert call");
        let delete = ts.find("DELETE FROM ${change.table_name}").expect("delete path");
        assert!(table_gate < upsert, "table gate must precede applyUpsert");
        assert!(table_gate < delete, "table gate must precede the DELETE");

        // Inside applyUpsert, the column gate precedes the SET clause and the INSERT column list.
        let f = ts.find("function applyUpsert").expect("applyUpsert definition");
        let col_gate = ts[f..]
            .find("assertSyncIdentifier('column', k)")
            .map(|i| i + f)
            .expect("the column gate must exist inside applyUpsert");
        let set_clause = ts[f..].find("const setClause").map(|i| i + f).expect("setClause build");
        // Needle unique to the actual INSERT statement — NOT `INSERT INTO ${table}`, which also
        // appears in applyUpsert's own doc comment above (the recursive source-scan trap).
        let insert = ts[f..].find("(${allKeys.join").map(|i| i + f).expect("insert column list build");
        assert!(col_gate < set_clause, "column gate must precede the SET clause");
        assert!(col_gate < insert, "column gate must precede the INSERT column list");

        // …and the table gate inside applyUpsert precedes both, too (reusable sink, self-guarding).
        let upsert_table_gate = ts[f..]
            .find("assertSyncIdentifier('table', table)")
            .map(|i| i + f)
            .expect("applyUpsert must gate its own table argument");
        assert!(upsert_table_gate < set_clause);
        assert!(upsert_table_gate < insert);

        // The gate is fail-closed: assertSyncIdentifier throws the stable error code inside its
        // own body (find-based bounds so we never byte-slice into the file's non-ASCII comments).
        let g = ts.find("function assertSyncIdentifier").expect("assertSyncIdentifier definition");
        let body_end = ts[g + 10..]
            .find("\nfunction ")
            .or_else(|| ts[g + 10..].find("\nexport "))
            .or_else(|| ts[g + 10..].find("\nlet "))
            .map(|i| i + g + 10)
            .unwrap_or(ts.len());
        let throws = ts[g..body_end].contains("throw new SyncPoisonError");
        let coded = ts[g..body_end].contains("SYNC_TABLE_NAME_INVALID")
            && ts[g..body_end].contains("SYNC_COLUMN_NAME_INVALID");
        assert!(throws, "the identifier gate must throw, not silently skip");
        assert!(coded, "and it must carry the stable table AND column error codes");
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B2DE2 §9 — legacy activity, re-confirmed. After an attestation, a
    // successful legacy sync invalidates readiness IN THE SAME breath; a
    // refused push does not count; legacy sync stays allowed (no blackout).
    // ═══════════════════════════════════════════════════════════════════════

    /// A cutover DB where the owner HAS attested — so `record_legacy_activity` is armed and any
    /// successful legacy sync must invalidate readiness together with landing its data.
    fn db_with_attestation() -> Connection {
        let conn = db();
        conn.execute(
            "INSERT INTO sync_cutover_state
               (tenant_id, branch_id, state, inventory_revision, current_attestation_id,
                protocol_v4_write_path_ready, legacy_activity_after_attestation, updated_at)
             VALUES ('tenant-1','branch-main','ready_for_protocol_activation',1,'att-1',0,0,'2026-07-16')",
            [],
        )
        .unwrap();
        conn
    }

    fn cutover_flags(conn: &Connection) -> (i64, String) {
        conn.query_row(
            "SELECT legacy_activity_after_attestation, state FROM sync_cutover_state
              WHERE tenant_id='tenant-1' AND branch_id='branch-main'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
    }

    // ── a successful legacy push lands the batch AND invalidates readiness, together ──
    #[test]
    fn successful_push_invalidates_readiness_in_the_same_transaction() {
        let mut conn = db_with_attestation();
        let n = push(&mut conn, &[change("p1"), change("p2")]).unwrap();
        assert_eq!(n, 2);
        assert_eq!(rows(&conn), 2, "the business batch landed — legacy sync stays allowed");
        let (flag, state) = cutover_flags(&conn);
        assert_eq!(flag, 1, "§9: legacy activity after attestation is recorded");
        assert_eq!(state, "activation_blocked", "§9: readiness is invalidated by the activity");
    }

    // ── a refused control-plane push is NOT a successful sync → does not count ──
    #[test]
    fn rejected_control_plane_push_does_not_count_as_activity() {
        let mut conn = db_with_attestation();
        let r = push(&mut conn, &[change_on("enrolled_devices", "d1", "insert")]);
        assert!(is_forbidden_err(&r));
        assert_eq!(rows(&conn), 0);
        let (flag, state) = cutover_flags(&conn);
        assert_eq!(flag, 0, "§9: a refused push is not activity — readiness stands");
        assert_eq!(state, "ready_for_protocol_activation", "state untouched");
    }

    // ── §11 — the batch and the invalidation are ONE transaction: a mid-batch failure
    //    rolls back BOTH, never landing data while the flag silently survives ──
    #[test]
    fn a_failed_push_rolls_back_both_the_batch_and_the_invalidation() {
        let mut conn = db_with_attestation();
        fail_on(&conn, "p2");
        assert!(push(&mut conn, &[change("p1"), change("p2")]).is_err());
        assert_eq!(rows(&conn), 0, "no changelog rows survive");
        let (flag, state) = cutover_flags(&conn);
        assert_eq!(flag, 0, "§11: the invalidation did not commit either — one transaction");
        assert_eq!(state, "ready_for_protocol_activation");
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B2DE4 §2 — the table-driven policy-bypass MATRIX. Five control-plane
    // tables × every dangerous variant, through PUSH and PULL. A canonical
    // forbidden name → ControlPlaneForbidden; ANY non-canonical form →
    // InvalidIdentifier (SYNC_TABLE_NAME_INVALID); no variant is ever accepted.
    // (Client Apply insert/update/delete runs the same matrix, behaviorally,
    // against a real sql.js DB in test/m6b2de4/identifier-apply-behavior.test.ts.)
    // ═══════════════════════════════════════════════════════════════════════

    #[derive(PartialEq, Debug)]
    enum Outcome {
        Forbidden,
        Invalid,
    }

    fn variants(name: &str) -> Vec<(String, Outcome)> {
        let mixed = {
            let mut c = name.chars();
            match c.next() {
                Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        };
        vec![
            (name.to_string(), Outcome::Forbidden), // the canonical forbidden name itself
            (name.to_uppercase(), Outcome::Invalid), // UPPERCASE
            (mixed, Outcome::Invalid),              // MixedCase
            (format!("main.{name}"), Outcome::Invalid), // schema-qualified
            (format!("temp.{name}"), Outcome::Invalid),
            (format!("\"{name}\""), Outcome::Invalid), // "quoted"
            (format!("`{name}`"), Outcome::Invalid),   // `quoted`
            (format!("[{name}]"), Outcome::Invalid),   // [quoted]
            (format!(" {name}"), Outcome::Invalid),    // leading whitespace
            (format!("{name} "), Outcome::Invalid),    // trailing whitespace
            (format!("{name}\n"), Outcome::Invalid),   // newline
            (format!("{name}\t"), Outcome::Invalid),   // tab
            (format!("{name};"), Outcome::Invalid),    // semicolon suffix
            (format!("{name}-- x"), Outcome::Invalid), // -- comment
            (format!("{name}/* x */"), Outcome::Invalid), // /* comment */
            (format!("{name}\u{0}"), Outcome::Invalid), // NUL
            (format!("{name}\u{7}"), Outcome::Invalid), // control char
            ("a".repeat(65), Outcome::Invalid),        // 65+ chars
        ]
    }

    const MATRIX_TABLES: &[&str] =
        &["enrolled_devices", "tenant_trust_roots", "root_custody", "users", "sync_cutover_state"];

    #[test]
    fn m_matrix_push_rejects_every_variant() {
        for table in MATRIX_TABLES {
            for (value, outcome) in variants(table) {
                let mut conn = db();
                let r = push(&mut conn, &[change_on(&value, "x", "update")]);
                match outcome {
                    Outcome::Forbidden => assert!(
                        matches!(r, Err(PushBatchError::ControlPlaneForbidden(_))),
                        "{table} / {value:?}: canonical forbidden name → ControlPlaneForbidden"
                    ),
                    Outcome::Invalid => {
                        assert!(
                            matches!(r, Err(PushBatchError::InvalidIdentifier(_))),
                            "{table} / {value:?}: non-canonical form → InvalidIdentifier"
                        );
                        // The denylist ALONE would miss it (not an exact name) — the charset gate
                        // is what catches it. That is the bypass, closed.
                        assert!(
                            !crate::sync::sync_policy::is_forbidden(&value),
                            "{value:?}: a non-canonical form is NOT an exact denylist hit"
                        );
                    }
                }
                assert_eq!(rows(&conn), 0, "{table} / {value:?}: no changelog row");
                assert!(r.is_err(), "{table} / {value:?}: no variant is ever accepted");
            }
        }
    }

    #[test]
    fn m_matrix_pull_withholds_every_variant() {
        for table in MATRIX_TABLES {
            for (value, outcome) in variants(table) {
                let scanned =
                    vec![pull_row(1, "products"), pull_row(2, &value), pull_row(3, "invoices")];
                let f = filter_forbidden_for_pull(scanned, 0);
                assert!(f.delivered.iter().all(|c| c.table_name != value), "{value:?}: withheld");
                assert_eq!(f.delivered.len(), 2, "{value:?}: the business rows still flow");
                assert_eq!(f.scanned_max, 3, "{value:?}: cursor advances past it");
                match outcome {
                    Outcome::Forbidden => assert_eq!(f.control_plane_filtered, 1, "{value:?}"),
                    Outcome::Invalid => assert_eq!(f.invalid_identifier_quarantined, 1, "{value:?}"),
                }
            }
        }
    }

    // ── §3 — a crafted table_name (control chars / newline / a megabyte) is refused, and its
    //    value is REDACTED: bounded, single-line, no punctuation leaks into a log line ──
    #[test]
    fn m_push_redacts_untrusted_table_names() {
        let attacks = [
            "products\n; DROP TABLE users; --".to_string(),
            "prod\tucts".to_string(),
            "products\u{0}".to_string(),
            "a".repeat(200_000),
        ];
        for value in attacks {
            let mut conn = db();
            let r = push(&mut conn, &[change_on(&value, "x", "update")]);
            assert!(matches!(r, Err(PushBatchError::InvalidIdentifier(_))), "{value:?}: refused");
            assert_eq!(rows(&conn), 0);
            let red = super::super::sync_policy::redact_identifier(&value);
            assert!(red.len() <= 40, "redaction is bounded ({} chars)", red.len());
            assert!(
                !red.contains('\n') && !red.contains('\t') && !red.contains('\u{0}'),
                "no control chars survive redaction"
            );
            assert!(!red.contains(';') && !red.contains('-'), "no SQL punctuation leaks");
        }
    }

    // ── §4 — a mixed changelog window: business, an invalid identifier, a control-plane row and
    //    another business row → only business delivered, cursor past BOTH filtered, counts split ──
    #[test]
    fn m_pull_mixed_window_delivers_only_business_with_split_diagnostics() {
        let scanned = vec![
            pull_row(10, "products"),
            pull_row(11, "DROP TABLE users"), // invalid identifier (spaces, uppercase)
            pull_row(12, "enrolled_devices"), // control-plane
            pull_row(13, "invoices"),
        ];
        let f = filter_forbidden_for_pull(scanned, 9);
        assert_eq!(f.delivered.len(), 2, "only the two business rows are delivered");
        assert!(f.delivered.iter().any(|c| c.table_name == "products"));
        assert!(f.delivered.iter().any(|c| c.table_name == "invoices"));
        assert!(f
            .delivered
            .iter()
            .all(|c| c.table_name != "enrolled_devices" && c.table_name != "DROP TABLE users"));
        assert_eq!(f.scanned_max, 13, "cursor past BOTH filtered rows — no head-of-line block");
        assert_eq!(f.control_plane_filtered, 1, "the enrolled_devices row");
        assert_eq!(f.invalid_identifier_quarantined, 1, "the 'DROP TABLE users' row");
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B3A §6/§13 — the poisoned-changelog DoS, CLOSED at the push ingress.
    //
    // Under B2DE this exact push was ACCEPTED: `products` is a canonical, allowed table_name and the
    // server stored `data` opaquely, so the poison landed in the changelog, was delivered, and
    // choked every client on apply (the head-of-line DoS). B3A validates the payload against the
    // table contract BEFORE the write, so the poisoned push is now refused and NOTHING lands. This
    // is the test that flipped: it used to prove the server accepted it.
    // ═══════════════════════════════════════════════════════════════════════
    #[test]
    fn m6_server_now_rejects_a_payload_column_poisoned_push() {
        let mut conn = db();
        let poisoned = SyncPushChange {
            change_id: None,
            table_name: "products".into(), // canonical, allowed — passes BOTH the denylist and charset
            record_id: "p1".into(),
            action: "update".into(),
            data: "{\"BadColumn\": 1, \"another bad\": 2}".into(), group_id: None, group_seq: None, group_size: None, group_checksum: None, // invalid column names in the payload
        };
        let r = push(&mut conn, &[poisoned]);
        assert!(
            matches!(
                r,
                Err(PushBatchError::SchemaViolation { code, .. })
                    if code == super::super::sync_schema::ERR_COLUMN_NAME_INVALID
            ),
            "§6: the payload-poisoned push is REFUSED (SYNC_COLUMN_NAME_INVALID), not accepted — got {r:?}"
        );
        assert_eq!(
            rows(&conn),
            0,
            "§6/§13: nothing lands in the changelog — no poison to detonate on any client later"
        );

        // A canonical-but-UNKNOWN column (not in the products contract) is refused too, as
        // SYNC_FIELD_NOT_ALLOWED (distinct from the non-canonical case above).
        let mut conn2 = db();
        let field_poison = SyncPushChange {
            change_id: None,
            table_name: "products".into(),
            record_id: "p2".into(),
            action: "update".into(),
            data: "{\"bad_column\": 1}".into(), group_id: None, group_seq: None, group_size: None, group_checksum: None
        };
        let r2 = push(&mut conn2, &[field_poison]);
        assert!(
            matches!(
                r2,
                Err(PushBatchError::SchemaViolation { code, .. })
                    if code == super::super::sync_schema::ERR_FIELD_NOT_ALLOWED
            ),
            "§5: a canonical-but-unknown column is SYNC_FIELD_NOT_ALLOWED — got {r2:?}"
        );
        assert_eq!(rows(&conn2), 0);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B2DE4 §7 — the legacy-activity FAILURE contract.
    // ═══════════════════════════════════════════════════════════════════════

    // ── an invalid-identifier push after attestation does NOT mark activity ──
    #[test]
    fn rejected_invalid_identifier_push_does_not_count_as_activity() {
        let mut conn = db_with_attestation();
        let r = push(&mut conn, &[change_on("BAD TABLE", "x", "update")]);
        assert!(matches!(r, Err(PushBatchError::InvalidIdentifier(_))));
        assert_eq!(rows(&conn), 0);
        let (flag, state) = cutover_flags(&conn);
        assert_eq!(flag, 0, "§7: a refused push is not activity — readiness stands");
        assert_eq!(state, "ready_for_protocol_activation");
    }

    // ── a successful pull records the activity marking ──
    #[test]
    fn successful_pull_records_activity_marking() {
        let mut conn = db_with_attestation();
        record_pull_activity(&mut conn, "tenant-1", "branch-main", "2026-07-17").unwrap();
        let (flag, state) = cutover_flags(&conn);
        assert_eq!(flag, 1, "§7: a successful pull marks legacy activity");
        assert_eq!(state, "activation_blocked");
    }

    // ── a failure to persist the pull marking is a HARD error (no successful response) ──
    #[test]
    fn pull_activity_persist_failure_is_a_hard_error() {
        let mut conn = db_with_attestation();
        conn.execute_batch(
            "CREATE TRIGGER boom_cutover BEFORE UPDATE ON sync_cutover_state
             BEGIN SELECT RAISE(ABORT, 'controlled cutover failure'); END;",
        )
        .unwrap();
        let r = record_pull_activity(&mut conn, "tenant-1", "branch-main", "2026-07-17");
        assert!(r.is_err(), "§7: a failed marking must be a hard error → sync_pull returns 500, no success");
        let (flag, _) = cutover_flags(&conn);
        assert_eq!(flag, 0, "the marking did not commit");
    }

    // ── Inactivity: the legacy path must not touch the new protocol columns ─
    #[test]
    fn legacy_push_writes_no_protocol_fields() {
        let mut conn = db();
        conn.execute_batch(
            "ALTER TABLE sync_changelog ADD COLUMN record_revision INTEGER;
             ALTER TABLE sync_changelog ADD COLUMN operation_id TEXT;
             ALTER TABLE sync_changelog ADD COLUMN protocol_version INTEGER;",
        )
        .unwrap();
        push(&mut conn, &[change("p1")]).unwrap();
        let (rev, op, pv): (Option<i64>, Option<String>, Option<i64>) = conn
            .query_row(
                "SELECT record_revision, operation_id, protocol_version FROM sync_changelog WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(rev.is_none() && op.is_none() && pv.is_none(), "legacy path stays legacy");
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B3A §12 — Q1–Q16: the schema-allowlist + pull-quarantine contract.
    // ═══════════════════════════════════════════════════════════════════════

    // A `db()` plus the real v0009 quarantine table (from the migration SQL, not a hand copy).
    fn db_q() -> Connection {
        let conn = db();
        conn.execute_batch(crate::sync::migrations::V0009_SYNC_SCHEMA_AND_QUARANTINE.up_sql).unwrap();
        conn
    }
    fn pull_full(id: i64, table: &str, record: &str, action: &str, data: &str) -> SyncChange {
        SyncChange {
            id,
            table_name: table.into(),
            record_id: record.into(),
            branch_id: "branch-main".into(),
            action: action.into(),
            data: data.into(),
            created_at: "n".into(),
            change_id: None, group_id: None, group_seq: None, group_size: None, group_checksum: None
        }
    }
    fn pull_d(id: i64, table: &str, action: &str, data: &str) -> SyncChange {
        pull_full(id, table, &format!("r{id}"), action, data)
    }
    fn pchg(table: &str, record: &str, action: &str, data: &str) -> SyncPushChange {
        SyncPushChange { table_name: table.into(), record_id: record.into(), action: action.into(), data: data.into(), change_id: None, group_id: None, group_seq: None, group_size: None, group_checksum: None }
    }
    fn open_quarantine(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM sync_change_quarantine WHERE state='open'", [], |r| r.get(0)).unwrap()
    }

    // ── Q1–Q8: server ingress (push) ─────────────────────────────────────────
    #[test]
    fn q1_valid_table_and_allowed_fields_accepted() {
        let mut conn = db();
        let n = push(&mut conn, &[pchg("products", "p1", "insert", r#"{"id":"p1","brand":"Rolex","name":"Sub"}"#)]).unwrap();
        assert_eq!(n, 1);
        assert_eq!(rows(&conn), 1);
    }

    #[test]
    fn q2_unknown_table_rejects_whole_batch() {
        let mut conn = db();
        let r = push(&mut conn, &[change("ok1"), change_on("some_unknown_table", "x", "update"), change("ok2")]);
        assert!(matches!(r, Err(PushBatchError::TableNotAllowed(_))), "got {r:?}");
        assert_eq!(rows(&conn), 0, "no partial acceptance");
    }

    #[test]
    fn q3_forbidden_table_rejects_whole_batch() {
        let mut conn = db();
        let r = push(&mut conn, &[change("ok1"), change_on("users", "x", "update")]);
        assert!(matches!(r, Err(PushBatchError::ControlPlaneForbidden(_))), "got {r:?}");
        assert_eq!(rows(&conn), 0);
    }

    #[test]
    fn q4_valid_table_unknown_field_rejected() {
        let mut conn = db();
        let r = push(&mut conn, &[pchg("products", "p1", "update", r#"{"bad_field":1}"#)]);
        assert!(
            matches!(r, Err(PushBatchError::SchemaViolation { code, .. }) if code == super::super::sync_schema::ERR_FIELD_NOT_ALLOWED),
            "got {r:?}"
        );
        assert_eq!(rows(&conn), 0);
    }

    #[test]
    fn q5_invalid_field_identifier_rejected() {
        let mut conn = db();
        let r = push(&mut conn, &[pchg("products", "p1", "update", r#"{"Bad Field":1}"#)]);
        assert!(
            matches!(r, Err(PushBatchError::SchemaViolation { code, .. }) if code == super::super::sync_schema::ERR_COLUMN_NAME_INVALID),
            "got {r:?}"
        );
        assert_eq!(rows(&conn), 0);
    }

    #[test]
    fn q6_invalid_payload_form_rejected() {
        for bad in [r#"[1,2,3]"#, r#""a string""#, "not json at all"] {
            let mut conn = db();
            let r = push(&mut conn, &[pchg("products", "p1", "update", bad)]);
            assert!(
                matches!(r, Err(PushBatchError::SchemaViolation { code, .. }) if code == super::super::sync_schema::ERR_PAYLOAD_INVALID),
                "{bad:?}: got {r:?}"
            );
            assert_eq!(rows(&conn), 0, "{bad:?}");
        }
    }

    #[test]
    fn q7_mixed_valid_invalid_batch_writes_nothing() {
        let mut conn = db();
        let r = push(&mut conn, &[change("ok1"), pchg("products", "p2", "update", r#"{"bad_field":1}"#), change("ok2")]);
        assert!(r.is_err());
        assert_eq!(rows(&conn), 0, "the surrounding valid rows do not survive — all-or-nothing");
    }

    #[test]
    fn q8_rejected_batch_is_not_legacy_activity() {
        let mut conn = db_with_attestation();
        let r = push(&mut conn, &[pchg("products", "p1", "update", r#"{"bad_field":1}"#)]);
        assert!(matches!(r, Err(PushBatchError::SchemaViolation { .. })));
        assert_eq!(rows(&conn), 0);
        let (flag, state) = cutover_flags(&conn);
        assert_eq!(flag, 0, "a refused push is not activity — readiness stands");
        assert_eq!(state, "ready_for_protocol_activation");
    }

    // ── Q9–Q16: server pull quarantine ───────────────────────────────────────
    #[test]
    fn q9_to_q13_pull_delivers_valid_quarantines_invalid_and_advances() {
        let mut conn = db_q();
        let scanned = vec![
            pull_d(1, "products", "update", r#"{"id":"r1","brand":"Rolex"}"#), // valid
            pull_d(2, "products", "update", r#"{"bad_field":1}"#),              // poison field
            pull_d(3, "some_unknown_table", "update", "{}"),                    // unknown table
            pull_d(4, "enrolled_devices", "update", "{}"),                      // control-plane
            pull_d(5, "invoices", "update", r#"{"id":"r5"}"#),                  // valid
        ];
        let f = filter_forbidden_for_pull(scanned, 0);
        // Q9 — only valid business rows delivered
        assert_eq!(f.delivered.len(), 2);
        assert!(f.delivered.iter().all(|c| c.table_name == "products" || c.table_name == "invoices"));
        // Q10 — every invalid DATA row quarantined; Q11 — control-plane only filtered (not quarantined)
        assert_eq!(f.invalid_field_quarantined, 1);
        assert_eq!(f.unknown_table_quarantined, 1);
        assert_eq!(f.control_plane_filtered, 1);
        assert_eq!(f.to_quarantine.len(), 2);
        // Q12 — cursor over ALL scanned ids (incl. withheld); Q13 — no head-of-line block
        assert_eq!(f.scanned_max, 5);
        persist_pull_quarantine(&mut conn, "tenant-1", "branch-main", "2026-07-18", &f.to_quarantine).unwrap();
        assert_eq!(open_quarantine(&conn), 2);
    }

    #[test]
    fn q14_identical_repull_does_not_duplicate_quarantine() {
        let mut conn = db_q();
        let mk = || vec![pull_d(2, "products", "update", r#"{"bad_field":1}"#)];
        persist_pull_quarantine(&mut conn, "tenant-1", "branch-main", "t1", &filter_forbidden_for_pull(mk(), 0).to_quarantine).unwrap();
        persist_pull_quarantine(&mut conn, "tenant-1", "branch-main", "t2", &filter_forbidden_for_pull(mk(), 0).to_quarantine).unwrap();
        let (cnt, occ): (i64, i64) = conn
            .query_row("SELECT COUNT(*), MAX(occurrence_count) FROM sync_change_quarantine", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(cnt, 1, "one row, deduped by change_id");
        assert_eq!(occ, 2, "occurrence_count bumped on re-pull, not a duplicate");
    }

    #[test]
    fn q15_quarantine_persist_failure_is_a_hard_error() {
        let mut conn = db_q();
        conn.execute_batch("DROP TABLE sync_change_quarantine").unwrap();
        let f = filter_forbidden_for_pull(vec![pull_d(2, "products", "update", r#"{"bad_field":1}"#)], 0);
        assert!(!f.to_quarantine.is_empty());
        // Persist fails → Err → sync_pull returns 500 → the client cursor never advances past it.
        assert!(persist_pull_quarantine(&mut conn, "tenant-1", "branch-main", "t", &f.to_quarantine).is_err());
    }

    #[test]
    fn q16_quarantine_stores_no_raw_secrets() {
        let mut conn = db_q();
        let secret_record = "super-secret-record-id-1234";
        let secret_payload = r#"{"password_hash":"TOPSECRET-HASH","bad_field":"leak-me-please"}"#;
        let scanned = vec![pull_full(2, "products", secret_record, "update", secret_payload)];
        let f = filter_forbidden_for_pull(scanned, 0);
        persist_pull_quarantine(&mut conn, "tenant-1", "branch-main", "t", &f.to_quarantine).unwrap();
        let (tbl, rec, pay): (String, String, String) = conn
            .query_row(
                "SELECT table_name_redacted, record_id_hash, payload_hash FROM sync_change_quarantine",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(!rec.contains("super-secret"), "record id is hashed, not raw");
        assert!(!pay.contains("TOPSECRET") && !pay.contains("leak-me"), "payload is hashed, not raw");
        assert!(rec.len() <= 8 && pay.len() <= 8, "hashes are bounded 8-hex");
        assert_eq!(tbl, "products<len=8>", "table name is redacted with its length");
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B3A1 §3/§4 — the per-table operation matrix (O1–O10).
    // ═══════════════════════════════════════════════════════════════════════

    // O1/O2/O3/O4/O5/O10 — table-driven over the WHOLE manifest: every allowed op is accepted, every
    // disallowed op is SYNC_OPERATION_NOT_ALLOWED (never silently reinterpreted), and the exact
    // insert/update/delete table counts are asserted (53/36/37 — proving the matrix is not uniform).
    // The counts are the canonical manifest's (`sync-business-schema.json`), the same ones the TS drift
    // gate pins (`test/m6b3a/manifest-drift.test.ts`): R6F (ab7f169) took `delete` from
    // sales_returns/sales_return_lines (37 → 35), R7A (aaa14d9, PP-10) added production_inputs/outputs
    // with insert+delete (50/36/35 → 52/36/37), PRE-G5 added repair_gold_usage_history with insert only
    // (52/36/37 → 53/36/37). This pin was not carried along the first two times.
    #[test]
    fn o1_o5_o10_operation_matrix_enforced_for_every_table() {
        let schema = super::super::sync_schema::schema();
        let (mut ins, mut upd, mut del) = (0usize, 0usize, 0usize);
        for (table, contract) in &schema.tables {
            for op in ["insert", "update", "delete"] {
                let mut conn = db();
                // §15.7 — eine Tabelle mit eigener Schlüsselspalte (product_models: product_id) trägt diese statt id.
                let data = if op == "delete" { "{}".to_string() } else { format!(r#"{{"{}":"x"}}"#, contract.key) };
                let data = data.as_str();
                let r = push(&mut conn, &[pchg(table, "x", op, data)]);
                if contract.ops.contains(op) {
                    assert!(r.is_ok(), "{table}/{op}: an allowed operation must be accepted, got {r:?}");
                    assert_eq!(rows(&conn), 1, "{table}/{op}");
                } else {
                    assert!(
                        matches!(&r, Err(PushBatchError::SchemaViolation { code, .. }) if *code == super::super::sync_schema::ERR_OPERATION_NOT_ALLOWED),
                        "{table}/{op}: a disallowed operation must be SYNC_OPERATION_NOT_ALLOWED, got {r:?}"
                    );
                    assert_eq!(rows(&conn), 0, "{table}/{op}: no changelog row — O10, never silently reinterpreted");
                }
            }
            if contract.ops.contains("insert") { ins += 1; }
            if contract.ops.contains("update") { upd += 1; }
            if contract.ops.contains("delete") { del += 1; }
        }
        // BULK METAL V1: bulk_lot_movements insert only (53 → 54 insert). INVOICE-LINES SYNC: the invoice edit
        // updates a kept line in place since v0.8.60 → invoice_lines gains update (36 → 37 update).
        // AGENT-DELETE-SYNC: deleting an agent transfer reports its deleted settlement payment rows →
        // agent_settlement_payments gains delete (37 → 38 delete).
        // STOCK-ADJUSTMENT Phase 1: the stock correction document stock_adjustments is inserted and updated by its
        // cancellation, never deleted (54 → 55 insert, 37 → 38 update).
        // OPENING BALANCES: the opening position document opening_balance_items is inserted and updated by its
        // cancellation, never deleted (55 → 56 insert, 38 → 39 update).
        // B1 OPENING ACCOUNTING: the opening document opening_account_items likewise (56 → 57 insert, 39 → 40 update).
        // PURCHASE-EDIT D14: a wrongly recorded purchase payment is voided (voided_*), never deleted → purchase_payments
        // gains update (40 → 41 update).
        // PURCHASE-EDIT Teil 3 (v0.8.91): an untouched purchase line is removed from a saved purchase → purchase_lines
        // gains delete, like invoice_lines/order_lines (38 → 39 delete).
        // CUSTOM-ORDER K2/K3a: order_deposit_applications and gold_payable_settlements are inserted and updated (status
        // ACTIVE → REVERSED), never deleted (57 → 59 insert, 41 → 43 update).
        // CUSTOMER ACCOUNT B1: party_offsets (invoice ↔ loan offset) is inserted and set REVERSED, never deleted
        // (59 → 60 insert, 43 → 44 update).
        // RECOVERY (§15.3/§15.5): 10 mirrored primary-only tables (insert, update, delete each — a deletion outside the app
        // must not be revived by a rebuild) → 70/54/49; §15.7 + 6 Primary-only-Tabellen → 76/60/55.
        assert_eq!((ins, upd, del), (76, 60, 55),"insert/update/delete table counts (O1: some tables have all 3; O4: e.g. purchase_inbox has no delete)");
    }

    // O6 — a mixed batch with one disallowed operation writes NOTHING (all-or-nothing).
    #[test]
    fn o6_mixed_valid_and_disallowed_operation_writes_nothing() {
        let mut conn = db();
        let r = push(
            &mut conn,
            &[
                pchg("products", "p1", "insert", r#"{"id":"p1"}"#),
                pchg("purchase_inbox", "pi1", "delete", "{}"), // purchase_inbox has no delete → not allowed
                pchg("invoices", "i1", "update", r#"{"id":"i1"}"#),
            ],
        );
        assert!(
            matches!(&r, Err(PushBatchError::SchemaViolation { code, .. }) if *code == super::super::sync_schema::ERR_OPERATION_NOT_ALLOWED),
            "got {r:?}"
        );
        assert_eq!(rows(&conn), 0, "the surrounding valid changes do not survive");
    }

    // O7/O9 — a HISTORICAL disallowed-operation changelog row is quarantined on pull (with the
    // operation code) and the cursor still advances past it.
    #[test]
    fn o7_o9_historical_disallowed_operation_is_quarantined_and_cursor_advances() {
        let mut conn = db_q();
        let scanned = vec![
            pull_d(1, "products", "update", r#"{"id":"r1"}"#),        // valid
            pull_d(2, "purchase_inbox", "delete", "{}"),             // disallowed op (purchase_inbox has no delete)
            pull_d(3, "invoices", "update", r#"{"id":"r3"}"#),        // valid
        ];
        let f = filter_forbidden_for_pull(scanned, 0);
        assert_eq!(f.delivered.len(), 2, "O7: the disallowed-op row is withheld");
        assert_eq!(f.to_quarantine.len(), 1);
        assert_eq!(
            f.to_quarantine[0].reason_code,
            super::super::sync_schema::ERR_OPERATION_NOT_ALLOWED,
            "O7: quarantined with the operation code"
        );
        assert_eq!(f.scanned_max, 3, "O9: cursor advances past the quarantined row");
        persist_pull_quarantine(&mut conn, "tenant-1", "branch-main", "t", &f.to_quarantine).unwrap();
        assert_eq!(open_quarantine(&conn), 1);
    }

    // ── M6-B3A1 §6 — the inner `data` payload's duplicate keys are refused (SYNC_PAYLOAD_DUPLICATE_KEY)
    //    at push; none bypasses the field/operation allowlist. (Envelope duplicates are proven in
    //    sync_schema::dup_scanner_detects_duplicates_at_every_object_level and rejected by sync_push.)
    #[test]
    fn dup_data_payload_keys_rejected_by_push() {
        for data in [r#"{"brand":"a","brand":"b"}"#, r#"{"bad_col":"a","bad_col":"b"}"#, r#"{"id":"a","id":"b"}"#] {
            let mut conn = db();
            let r = push(&mut conn, &[pchg("products", "p1", "update", data)]);
            assert!(
                matches!(&r, Err(PushBatchError::SchemaViolation { code, .. }) if *code == super::super::sync_schema::ERR_PAYLOAD_DUPLICATE_KEY),
                "{data}: got {r:?}"
            );
            assert_eq!(rows(&conn), 0, "{data}: no changelog row for a duplicate-key payload");
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B3A2 §5 — released-legacy (v0.8.23) payload compatibility.
    // ═══════════════════════════════════════════════════════════════════════

    // The EXACT payloads the v0.8.23 mobile picture uploader sends (mobile_page.rs, byte-identical at
    // tag v0.8.23 = 114cc64) MUST all be accepted by the current embedded server — no quarantine, no
    // operation/field false-rejection. Notably the purchase_inbox INSERT the desktop never emits.
    #[test]
    fn legacy_compat_v0823_mobile_fixtures_are_accepted() {
        let mobile: &[(&str, &str, &str)] = &[
            ("products", "insert", r#"{"id":"p1","branch_id":"b","category_id":"cat-watch","brand":"Rolex","name":"Sub","sku":null,"quantity":1,"condition":"","scope_of_delivery":"[]","purchase_date":"2026-07-18","purchase_price":100,"purchase_currency":"BHD","planned_sale_price":null,"stock_status":"in_stock","tax_scheme":"MARGIN","source_type":"OWN","notes":null,"images":"[]","image_hash":null,"attributes":"{}","created_at":"t","updated_at":"t","created_by":null}"#),
            ("customers", "insert", r#"{"id":"c1","branch_id":"b","first_name":"A","last_name":"B","created_at":"t","updated_at":"t"}"#),
            ("repairs", "insert", r#"{"id":"r1","branch_id":"b","repair_number":"REP","voucher_code":"ABCD1234","customer_id":"c1","item_brand":"X","item_model":"Y","issue_description":"broken","repair_type":"internal","status":"received","received_at":"t","images":"[]","notes":null,"created_at":"t","updated_at":"t","created_by":null}"#),
            ("purchase_inbox", "insert", r#"{"id":"pi1","branch_id":"b","images":"[]","note":null,"status":"pending","created_at":"t","created_by":null}"#),
        ];
        for (t, op, data) in mobile {
            let mut conn = db();
            let n = push(&mut conn, &[pchg(t, "x", op, data)])
                .unwrap_or_else(|e| panic!("v0.8.23 mobile {t}/{op} MUST be accepted, got {e:?}"));
            assert_eq!(n, 1, "{t}/{op}");
            assert_eq!(rows(&conn), 1, "{t}/{op}");
        }
        // representative non-uniform desktop cases (insert-only ledger, invoice_lines insert/update/delete —
        // the invoice edit updates a kept line in place since v0.8.60).
        let desktop: &[(&str, &str, &str)] = &[
            ("ledger_entries", "insert", r#"{"id":"l1","account":"CASH","amount":"5"}"#),
            ("invoice_lines", "insert", r#"{"id":"il1","invoice_id":"i1"}"#),
            ("invoice_lines", "update", r#"{"id":"il1","invoice_id":"i1","quantity":2,"line_total":"50"}"#),
            ("invoice_lines", "delete", "{}"),
        ];
        for (t, op, data) in desktop {
            let mut conn = db();
            assert!(push(&mut conn, &[pchg(t, "x", op, data)]).is_ok(), "{t}/{op} must be accepted");
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B3A2 §9/§10/§11 — the raw-body route contract.
    // ═══════════════════════════════════════════════════════════════════════

    // §9 — the 50 MB body limit is configured AND applied to the router (unchanged by the Bytes
    // switch). Derived from the max legit batch: pushChanges LIMITs 100 changes and a mobile photo
    // (1600px @ 0.85) is ~0.5 MB base64 → ~50 MB worst case. axum's DefaultBodyLimit returns 413
    // BEFORE the handler buffers the body, so an oversized body triggers no JSON parse, no DB write,
    // no quarantine and no legacy-activity mark.
    #[test]
    fn raw_body_50mb_limit_configured_and_applied() {
        // §3 — the production limit is the constant, applied via build_api_router; mod.rs passes the
        // constant (never a smaller literal). The BEHAVIOURAL boundary proof is the runtime
        // integration test `raw_push_runtime::body_limit_boundary`.
        assert_eq!(MAX_SYNC_PUSH_BODY_BYTES, 50 * 1024 * 1024, "the production limit is 50 MB");
        let r = include_str!("routes.rs");
        let prod = &r[..r.find("#[cfg(test)]").unwrap_or(r.len())];
        assert!(prod.contains("DefaultBodyLimit::max(body_limit)"), "build_api_router applies the parametrized limit");
        let m = include_str!("mod.rs");
        assert!(
            m.contains("build_api_router(state.clone(), routes::MAX_SYNC_PUSH_BODY_BYTES)"),
            "production builds the router with the 50 MB constant"
        );
    }

    // §11 — gate order. `sync_push` takes the raw Bytes body; the write gate runs first, THEN the
    // duplicate scan, THEN the parse, THEN the DB apply. Auth is a route_layer on the protected
    // routes, so it runs before every protected handler. Therefore no unauthenticated request reaches
    // the expensive dup scan, a changelog write, a quarantine write or an activity mark.
    #[test]
    fn raw_body_gate_order_auth_before_dup_scan_and_db() {
        let src = include_str!("routes.rs");
        let prod = &src[..src.find("#[cfg(test)]").unwrap_or(src.len())];
        assert!(prod.contains("body: axum::body::Bytes"), "sync_push takes the raw Bytes body");
        let push_at = prod.find("async fn sync_push").expect("sync_push");
        let body = &prod[push_at..];
        let gate = body.find("may_write_sync()").expect("primary gate");
        let dup = body.find("contains_duplicate_json_key").expect("dup scan");
        let parse = body.find("SyncPushRequest = serde_json::from_str").expect("parse");
        let apply = body.find("apply_legacy_push_batch").expect("apply");
        assert!(gate < dup, "the primary/write gate precedes the duplicate scan");
        assert!(dup < parse && parse < apply, "dup scan + parse precede the DB apply");
        // auth composition: a route_layer over the protected routes (incl. /sync/push).
        assert!(prod.contains("route_layer(middleware::from_fn_with_state"), "auth is a route_layer");
        assert!(prod.contains(".route(\"/sync/push\", post(sync_push))"), "/sync/push is protected");
    }

    // §10 — the parse contract the Bytes handler enforces, tested on the EXACT calls sync_push makes
    // (`str::from_utf8` then `serde_json::from_str::<SyncPushRequest>`): valid → Ok; empty / malformed
    // / wrong-structure / trailing-garbage → Err (→ 400); non-UTF-8 bytes rejected before JSON.
    #[test]
    fn raw_body_parse_contract() {
        assert!(serde_json::from_str::<SyncPushRequest>(r#"{"changes":[]}"#).is_ok());
        assert!(serde_json::from_str::<SyncPushRequest>(
            r#"{"changes":[{"table_name":"products","record_id":"p","action":"insert","data":"{}"}]}"#
        ).is_ok());
        for bad in [
            "",                       // empty
            "   ",                    // whitespace only
            "not json at all",       // malformed
            "{",                      // truncated
            r#"{"foo":1}"#,          // wrong structure (no `changes`)
            r#"{"changes":{}}"#,     // wrong type for `changes`
            r#"{"changes":[]}x"#,    // trailing garbage
            r#"{"changes":[]} {"a":1}"#, // two values
        ] {
            assert!(serde_json::from_str::<SyncPushRequest>(bad).is_err(), "must be a 400: {bad:?}");
        }
        // A non-UTF-8 body is rejected by the handler's `str::from_utf8` BEFORE any JSON handling —
        // arbitrary binary is never treated as JSON. Built at runtime so the check is not const-folded.
        let non_utf8: Vec<u8> = (0u8..4).map(|i| [0xff, 0xfe, 0x00, 0x01][i as usize]).collect();
        assert!(std::str::from_utf8(&non_utf8).is_err());
    }

    // ═══════════════════════════════════════════════════════════════════════
    // M6-B3A3 §2/§4/§5 + M6-B3A4 §3–§10 — RUNTIME integration proof: drive the ACTUAL production route.
    //
    // No rebuilt handler, no direct sync_push() call, no source-scan-as-proof. Every request goes
    // through `build_api_router` — the SAME function `SyncServer::start` runs in production — via
    // `tower::oneshot`: real /api/sync/push route, real auth middleware, real primary/write gate,
    // real DefaultBodyLimit, real AppState + test DB. Only the body-limit VALUE differs (a small
    // limit so the exact boundary is proven without a 50 MB allocation); the router construction and
    // layer order are identical to production.
    //
    // B3A3 proved the body-limit boundary and basic auth/primary order. B3A4 completes the raw-route
    // contract on the SAME real router: the JSON content-type matrix (C1–C6), the full JSON route
    // matrix (J1–J11), the full auth matrix (A1–A5), the primary/write-gate matrix (P1–P3), a
    // table-driven DB non-mutation proof over every rejection class, a full successful desktop push
    // with the legacy-activity contract, and the released mobile fixtures end-to-end. B3A5 hardens the
    // non-mutation proof to the FULL cutover state (state / activity flag / timestamp / attestation id),
    // runs the whole negative matrix against an ARMED cutover row to prove no rejected request ever sets
    // state=activation_blocked, and adds the positive attestation contract (a valid push DOES block it).
    // ═══════════════════════════════════════════════════════════════════════
    // ═══════════════════════════════════════════════════════════════════════
    // B2-I1 — dauerhafte Änderungskennung: Idempotenz, Konflikt, Einzelbestätigung, Altbestand.
    // ═══════════════════════════════════════════════════════════════════════
    /// B2-G2 — Vorgangsgruppen am Server: Staging bis vollständig, dann die ganze Gruppe zusammenhängend in den Log.
    mod b2_g2 {
        use super::*;

        const G: &str = "11111111-2222-4333-8444-555555555555";
        fn cid(n: u32) -> String { format!("00000000-0000-4000-8000-{n:012}") }
        fn db_g() -> Connection {
            let conn = db();
            conn.execute_batch(
                "ALTER TABLE sync_changelog ADD COLUMN record_revision INTEGER;
                 ALTER TABLE sync_changelog ADD COLUMN operation_id TEXT;
                 ALTER TABLE sync_changelog ADD COLUMN protocol_version INTEGER;",
            )
            .unwrap();
            conn.execute_batch(crate::sync::migrations::V0021_LEGACY_CHANGE_IDENTITY.up_sql).unwrap();
            conn.execute_batch(crate::sync::migrations::V0009_SYNC_SCHEMA_AND_QUARANTINE.up_sql).unwrap();
            conn.execute_batch(crate::sync::migrations::V0022_LEGACY_CHANGE_GROUPS.up_sql).unwrap();
            conn
        }
        fn teil(n: u32, seq: i64, size: i64) -> SyncPushChange {
            SyncPushChange {
                table_name: "products".into(),
                record_id: format!("p{n}"),
                action: "update".into(),
                data: format!(r#"{{"id":"p{n}"}}"#),
                change_id: Some(cid(n)),
                group_id: Some(G.into()),
                group_seq: Some(seq),
                group_size: Some(size),
                group_checksum: if size > 1 { Some(summe(size)) } else { None },
            }
        }
        /// Prüfsumme der Standardgruppe G mit den Teilen n = 1..size (wie `teil(n, n, size)`).
        fn summe(size: i64) -> String {
            let rows: Vec<(i64, String, String, String, String, String)> = (1..=size)
                .map(|k| (k, cid(k as u32), "products".into(), format!("p{k}"), "update".into(), format!(r#"{{"id":"p{k}"}}"#)))
                .collect();
            group_checksum(G, size, &rows)
        }
        fn acked(conn: &mut Connection, changes: &[SyncPushChange]) -> Result<Vec<PushAck>, PushBatchError> {
            apply_legacy_push_batch_acked(conn, "tenant-1", "branch-main", "self-desktop", "2026-12-11", changes)
        }
        fn log(conn: &Connection) -> i64 { conn.query_row("SELECT COUNT(*) FROM sync_changelog", [], |r| r.get(0)).unwrap() }
        fn staging(conn: &Connection) -> i64 { conn.query_row("SELECT COUNT(*) FROM sync_group_staging", [], |r| r.get(0)).unwrap() }

        #[test]
        fn g2_ganze_gruppe_in_einem_stapel_landet_zusammenhaengend() {
            let mut conn = db_g();
            let a = acked(&mut conn, &[teil(1, 1, 3), teil(2, 2, 3), teil(3, 3, 3)]).unwrap();
            assert!(a.iter().all(|x| x.status == "committed"), "{a:?}");
            assert_eq!(log(&conn), 3);
            assert_eq!(staging(&conn), 0);
            let ids: Vec<(i64, i64)> = conn
                .prepare("SELECT id, group_seq FROM sync_changelog ORDER BY id").unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(|r| r.unwrap()).collect();
            assert_eq!(ids, vec![(1, 1), (2, 2), (3, 3)], "zusammenhängend, in Gruppenreihenfolge");
        }

        #[test]
        fn g2_teilstapel_bleiben_im_staging_bis_vollstaendig() {
            let mut conn = db_g();
            let a = acked(&mut conn, &[teil(1, 1, 3), teil(2, 2, 3)]).unwrap();
            assert!(a.iter().all(|x| x.status == "staged"), "{a:?}");
            assert_eq!(log(&conn), 0, "keine Teilanwendung: nichts im Log");
            assert_eq!(staging(&conn), 2);
            // verlorene Antwort: derselbe Teil noch einmal → idempotent, weiter staged
            let again = acked(&mut conn, &[teil(2, 2, 3)]).unwrap();
            assert_eq!(again[0].status, "staged");
            assert_eq!(staging(&conn), 2);
            // letzter Teil → die ganze Gruppe wandert
            let last = acked(&mut conn, &[teil(3, 3, 3)]).unwrap();
            assert_eq!(last[0].status, "committed");
            assert_eq!(log(&conn), 3);
            assert_eq!(staging(&conn), 0);
            // danach: Wiederholung eines frühen Teils → duplicate (schon im Log)
            let dup = acked(&mut conn, &[teil(1, 1, 3)]).unwrap();
            assert_eq!(dup[0].status, "duplicate");
            assert_eq!(log(&conn), 3);
        }

        #[test]
        fn g2_widerspruechliche_gruppenangaben_werden_abgelehnt() {
            let mut conn = db_g();
            let mut x = teil(1, 1, 2); x.group_size = None;
            assert!(matches!(acked(&mut conn, &[x]), Err(PushBatchError::GroupInvalid)));
            let mut y = teil(1, 3, 2); y.group_seq = Some(3);
            assert!(matches!(acked(&mut conn, &[y]), Err(PushBatchError::GroupInvalid)));
            let mut z = teil(1, 1, 2); z.change_id = None;
            assert!(matches!(acked(&mut conn, &[z]), Err(PushBatchError::GroupInvalid)));
            acked(&mut conn, &[teil(1, 1, 2)]).unwrap();
            assert!(matches!(acked(&mut conn, &[teil(2, 2, 3)]), Err(PushBatchError::GroupInvalid)), "andere Größe");
            // gleiche Position, andere Kennung → Konflikt, nichts geschrieben
            assert!(matches!(acked(&mut conn, &[teil(9, 1, 2)]), Err(PushBatchError::ChangeIdConflict(_))));
            assert_eq!(staging(&conn), 1);
            assert_eq!(log(&conn), 0);
        }

        #[test]
        fn g2_einzelgruppe_und_ohne_gruppe_unveraendert_direkt_im_log() {
            let mut conn = db_g();
            let mut s = teil(1, 1, 1); s.group_id = Some("22222222-3333-4444-8555-666666666666".into());
            let mut h = teil(2, 1, 1); h.group_id = None; h.group_seq = None; h.group_size = None;
            let a = acked(&mut conn, &[s, h]).unwrap();
            assert!(a.iter().all(|x| x.status == "committed"));
            assert_eq!(log(&conn), 2);
            assert_eq!(staging(&conn), 0);
        }

        // §11.6 — derselbe Vektor wie test/b2-sync/g3-group-checksum.test.ts (TS group-checksum.ts): Byte für Byte gleich.
        #[test]
        fn g3_pruefsumme_gleich_wie_typescript() {
            let rows = vec![
                (2, cid(2), "products".to_string(), "p2".to_string(), "delete".to_string(), "{}".to_string()),
                (1, cid(1), "products".to_string(), "p1".to_string(), "update".to_string(), r#"{"id":"p1","name":"Ä\nx"}"#.to_string()),
            ];
            assert_eq!(group_checksum(G, 2, &rows), "6c0e7733c75ae2a51ce028d99a728f987d06d0dad707f663b837adbb6dbc549a");
        }

        #[test]
        fn g3_pruefsumme_vollstaendigkeit_inhalt_reihenfolge_wiederholung() {
            // fehlt bei Größe > 1 → abgelehnt
            let mut conn = db_g();
            let mut ohne = teil(1, 1, 2); ohne.group_checksum = None;
            assert!(matches!(acked(&mut conn, &[ohne]), Err(PushBatchError::GroupInvalid)), "ohne Prüfsumme");
            let mut kaputt = teil(1, 1, 2); kaputt.group_checksum = Some("xyz".into());
            assert!(matches!(acked(&mut conn, &[kaputt]), Err(PushBatchError::GroupInvalid)), "keine SHA-256");
            // falsche Prüfsumme (gültige Form) → beim Abschluss NICHTS im Log, ganzer Stapel zurück
            let falsch = "0".repeat(64);
            let mut a = teil(1, 1, 2); a.group_checksum = Some(falsch.clone());
            let mut b = teil(2, 2, 2); b.group_checksum = Some(falsch.clone());
            assert!(matches!(acked(&mut conn, &[a, b]), Err(PushBatchError::GroupInvalid)), "Prüfsumme passt nicht");
            assert_eq!((log(&conn), staging(&conn)), (0, 0));
            // Inhalt geändert (Teil 2 mit anderem Inhalt, Prüfsumme der echten Gruppe) → abgelehnt
            let mut c = teil(2, 2, 2); c.data = r#"{"id":"p2","name":"anders"}"#.into();
            assert!(matches!(acked(&mut conn, &[teil(1, 1, 2), c]), Err(PushBatchError::GroupInvalid)), "Inhalt");
            assert_eq!((log(&conn), staging(&conn)), (0, 0));
            // Reihenfolge vertauscht (Positionen getauscht) → abgelehnt
            let mut d = teil(1, 2, 2); let mut e = teil(2, 1, 2);
            d.group_checksum = Some(summe(2)); e.group_checksum = Some(summe(2));
            assert!(matches!(acked(&mut conn, &[d, e]), Err(PushBatchError::GroupInvalid)), "Reihenfolge");
            assert_eq!((log(&conn), staging(&conn)), (0, 0));
            // in Teilen, Wiederholung unverändert → staged, dann vollständig → committed
            assert_eq!(acked(&mut conn, &[teil(1, 1, 2)]).unwrap()[0].status, "staged");
            assert_eq!(acked(&mut conn, &[teil(1, 1, 2)]).unwrap()[0].status, "staged", "unveränderte Wiederholung");
            // Wiederholung desselben Teils mit anderer Prüfsumme → Konflikt, nichts geschrieben
            let mut f = teil(1, 1, 2); f.group_checksum = Some("1".repeat(64));
            assert!(matches!(acked(&mut conn, &[f]), Err(PushBatchError::ChangeIdConflict(_))), "geänderte Wiederholung");
            // weiterer Teil mit anderer Prüfsumme als der gestagte → abgelehnt
            let mut g = teil(2, 2, 2); g.group_checksum = Some("2".repeat(64));
            assert!(matches!(acked(&mut conn, &[g]), Err(PushBatchError::GroupInvalid)), "Teile nennen verschiedene Prüfsummen");
            assert_eq!(acked(&mut conn, &[teil(2, 2, 2)]).unwrap()[0].status, "committed");
            assert_eq!((log(&conn), staging(&conn)), (2, 0));
            let s: Vec<Option<String>> = conn.prepare("SELECT group_checksum FROM sync_changelog ORDER BY id").unwrap()
                .query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
            assert_eq!(s, vec![Some(summe(2)), Some(summe(2))], "die Prüfsumme reist im Log mit (Pull)");
        }

        #[test]
        fn g2_pull_fenster_schneidet_keine_gruppe() {
            let mut conn = db_g();
            acked(&mut conn, &[teil(1, 1, 3), teil(2, 2, 3), teil(3, 3, 3)]).unwrap();
            let first: Vec<SyncChange> = conn
                .prepare("SELECT id, table_name, record_id, branch_id, action, data, created_at, operation_id, group_id, group_seq, group_size
                            FROM sync_changelog WHERE id <= 1").unwrap()
                .query_map([], |row| Ok(SyncChange {
                    id: row.get(0)?, table_name: row.get(1)?, record_id: row.get(2)?, branch_id: row.get(3)?, action: row.get(4)?,
                    data: row.get(5)?, created_at: row.get(6)?, change_id: row.get(7)?, group_id: row.get(8)?, group_seq: row.get(9)?,
                    group_size: row.get(10)?, group_checksum: None,
                })).unwrap().map(|r| r.unwrap()).collect();
            let ext = extend_to_group_end(&conn, "tenant-1", first).unwrap();
            assert_eq!(ext.iter().map(|c| c.id).collect::<Vec<_>>(), vec![1, 2, 3]);
            assert_eq!(stalled_groups(&conn, "tenant-1"), 0);
            acked(&mut conn, &[SyncPushChange { group_id: Some("33333333-4444-4555-8666-777777777777".into()), ..teil(7, 1, 2) }]).unwrap();
            conn.execute("UPDATE sync_group_staging SET staged_at = '2020-01-01T00:00:00Z'", []).unwrap();
            assert_eq!(stalled_groups(&conn, "tenant-1"), 1, "GROUP_STALLED sichtbar, nichts gelöscht");
            assert_eq!(staging(&conn), 1);
        }
    }

    mod b2_i1 {
        use super::*;
        use crate::sync::{auth, primary, routes, AppState};
        use axum::body::Body;
        use axum::http::Request;
        use std::sync::Arc;
        use tokio::sync::Mutex;
        use tower::util::ServiceExt;

        const A: &str = "0f8e2c1a-5b3d-4e6f-8a9b-1c2d3e4f5a6b";
        const B: &str = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";

        /// Der Legacy-Log mit den v0011-Spalten und dem v0021-Index — wie in jeder echten Server-Datenbank.
        fn db_i1() -> Connection {
            let conn = db();
            conn.execute_batch(
                "ALTER TABLE sync_changelog ADD COLUMN record_revision INTEGER;
                 ALTER TABLE sync_changelog ADD COLUMN operation_id TEXT;
                 ALTER TABLE sync_changelog ADD COLUMN protocol_version INTEGER;",
            )
            .unwrap();
            conn.execute_batch(crate::sync::migrations::V0021_LEGACY_CHANGE_IDENTITY.up_sql).unwrap();
            conn.execute_batch(crate::sync::migrations::V0009_SYNC_SCHEMA_AND_QUARANTINE.up_sql).unwrap();
            conn.execute_batch(crate::sync::migrations::V0022_LEGACY_CHANGE_GROUPS.up_sql).unwrap(); // B2-G2
            conn
        }
        fn mit(id: &str, record: &str, data: &str) -> SyncPushChange {
            SyncPushChange {
                table_name: "products".into(),
                record_id: record.into(),
                action: "update".into(),
                data: data.into(),
                change_id: Some(id.into()), group_id: None, group_seq: None, group_size: None, group_checksum: None
            }
        }
        fn acked(conn: &mut Connection, changes: &[SyncPushChange]) -> Result<Vec<PushAck>, PushBatchError> {
            apply_legacy_push_batch_acked(conn, "tenant-1", "branch-main", "self-desktop", "2026-12-10", changes)
        }
        fn zeilen(conn: &Connection, id: &str) -> i64 {
            conn.query_row("SELECT COUNT(*) FROM sync_changelog WHERE operation_id = ?1", [id], |r| r.get(0)).unwrap()
        }

        #[test]
        fn i1_neue_kennung_landet_in_operation_id_mit_protokoll_3() {
            let mut conn = db_i1();
            let a = acked(&mut conn, &[mit(A, "p1", r#"{"id":"p1"}"#)]).unwrap();
            assert_eq!(a, vec![PushAck { change_id: Some(A.into()), status: "committed", server_id: 1 }]);
            let (op, pv): (String, i64) = conn
                .query_row("SELECT operation_id, protocol_version FROM sync_changelog WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            assert_eq!((op.as_str(), pv), (A, 3));
        }

        #[test]
        fn i1_wiederholung_nach_verlorener_antwort_oder_neustart_ist_idempotent() {
            let mut conn = db_i1();
            acked(&mut conn, &[mit(A, "p1", r#"{"id":"p1","notes":"1"}"#), mit(B, "p2", r#"{"id":"p2"}"#)]).unwrap();
            // Antwort verloren / Neustart: derselbe Stapel noch einmal.
            let a = acked(&mut conn, &[mit(A, "p1", r#"{"id":"p1","notes":"1"}"#), mit(B, "p2", r#"{"id":"p2"}"#)]).unwrap();
            assert_eq!(a[0], PushAck { change_id: Some(A.into()), status: "duplicate", server_id: 1 });
            assert_eq!(a[1], PushAck { change_id: Some(B.into()), status: "duplicate", server_id: 2 });
            assert_eq!(rows(&conn), 2, "keine zweite Zeile");
            assert_eq!(apply_legacy_push_batch(&mut conn, "tenant-1", "branch-main", "self-desktop", "t", &[mit(A, "p1", r#"{"id":"p1","notes":"1"}"#)]).unwrap(), 0);
        }

        #[test]
        fn i1_gleiche_kennung_anderer_inhalt_ist_konflikt_und_schreibt_nichts() {
            let mut conn = db_i1();
            acked(&mut conn, &[mit(A, "p1", r#"{"id":"p1","notes":"1"}"#)]).unwrap();
            let r = acked(&mut conn, &[mit(B, "p2", r#"{"id":"p2"}"#), mit(A, "p1", r#"{"id":"p1","notes":"2"}"#)]);
            match r {
                Err(PushBatchError::ChangeIdConflict(ids)) => assert_eq!(ids, vec![A.to_string()]),
                other => panic!("Konflikt erwartet, war {other:?}"),
            }
            assert_eq!(rows(&conn), 1, "der ganze Stapel schreibt nichts — auch B nicht");
            let d: String = conn.query_row("SELECT data FROM sync_changelog WHERE id = 1", [], |r| r.get(0)).unwrap();
            assert_eq!(d, r#"{"id":"p1","notes":"1"}"#, "nie überschrieben");
            // Andere Tabelle/Datensatz/Aktion unter derselben Kennung ist ebenso ein Konflikt.
            assert!(matches!(acked(&mut conn, &[mit(A, "p9", r#"{"id":"p1","notes":"1"}"#)]), Err(PushBatchError::ChangeIdConflict(_))));
            let mut anders = mit(A, "p1", r#"{"id":"p1","notes":"1"}"#);
            anders.action = "insert".into();
            assert!(matches!(acked(&mut conn, &[anders]), Err(PushBatchError::ChangeIdConflict(_))));
        }

        #[test]
        fn i1_dieselbe_kennung_zweimal_im_stapel() {
            let mut conn = db_i1();
            let a = acked(&mut conn, &[mit(A, "p1", "{}"), mit(A, "p1", "{}")]).unwrap();
            assert_eq!(a[0].status, "committed");
            assert_eq!(a[1], PushAck { change_id: Some(A.into()), status: "duplicate", server_id: a[0].server_id });
            assert_eq!(zeilen(&conn, A), 1);
            assert!(matches!(acked(&mut conn, &[mit(B, "p1", "{}"), mit(B, "p1", r#"{"notes":"x"}"#)]), Err(PushBatchError::ChangeIdConflict(_))));
            assert_eq!(zeilen(&conn, B), 0);
        }

        #[test]
        fn i1_gemischter_bestand_historisch_ohne_kennung_bleibt_wie_bisher() {
            let mut conn = db_i1();
            let a = acked(&mut conn, &[change("h1"), mit(A, "p1", "{}"), change("h1")]).unwrap();
            assert_eq!(a.iter().map(|x| x.status).collect::<Vec<_>>(), vec!["committed"; 3]);
            assert_eq!(a[0].change_id, None);
            assert_eq!(rows(&conn), 3, "ohne Kennung keine Erkennung — wie bisher, nichts erfunden");
            let ohne: i64 = conn
                .query_row("SELECT COUNT(*) FROM sync_changelog WHERE operation_id IS NULL AND protocol_version IS NULL", [], |r| r.get(0))
                .unwrap();
            assert_eq!(ohne, 2);
        }

        #[test]
        fn i1_ungueltige_kennung_wird_abgewiesen() {
            let mut conn = db_i1();
            for bad in ["", "abc", "0F8E2C1A-5B3D-4E6F-8A9B-1C2D3E4F5A6B", "0f8e2c1a5b3d4e6f8a9b1c2d3e4f5a6b0000", "0f8e2c1a-5b3d-4e6f-8a9b-1c2d3e4f5a6g"] {
                assert!(matches!(acked(&mut conn, &[change("h"), mit(bad, "p1", "{}")]), Err(PushBatchError::ChangeIdInvalid)), "{bad}");
            }
            assert_eq!(rows(&conn), 0);
        }

        #[test]
        fn i1_eindeutigkeit_haelt_auch_am_schreiber_vorbei() {
            let conn = db_i1();
            let ins = "INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at, operation_id)
                       VALUES ('tenant-1','branch-main','products','p1','update','{}','x','t', ?1)";
            conn.execute(ins, [A]).unwrap();
            assert!(conn.execute(ins, [A]).is_err(), "der Teilindex verweigert eine zweite Zeile");
            conn.execute("INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at) VALUES ('tenant-1','branch-main','products','p1','update','{}','x','t')", []).unwrap();
            conn.execute("INSERT INTO sync_changelog (tenant_id, branch_id, table_name, record_id, action, data, user_id, created_at) VALUES ('tenant-1','branch-main','products','p1','update','{}','x','t')", []).unwrap();
        }

        #[test]
        fn i1_fehler_im_stapel_bestaetigt_nichts() {
            let mut conn = db_i1();
            fail_on(&conn, "p2");
            assert!(acked(&mut conn, &[mit(A, "p1", "{}"), mit(B, "p2", "{}")]).is_err());
            assert_eq!(rows(&conn), 0, "kein Commit → keine Zeile, keine Bestätigung");
        }

        // ── über den echten Router: Einzelbestätigung und 409 ──────────────────────────────────────────────────────
        const SECRET: &str = "b2-i1-secret";
        fn self_token() -> String {
            static T: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            T.get_or_init(|| auth::create_token(crate::sync::reauthorize::SELF_PRINCIPAL_ID, "tenant-1", "branch-main", "owner", SECRET).unwrap()).clone()
        }
        fn state() -> Arc<AppState> {
            Arc::new(AppState {
                db: Mutex::new(db_i1()),
                jwt_secret: SECRET.to_string(),
                self_token: Some(self_token()),
                frontend_db_path: std::path::PathBuf::from("b2-i1-frontend.db"),
                data_root: crate::data_root::DataRoot::for_test(std::env::temp_dir().join("lataif-b2-i1-root")),
                primary_state: primary::State::Primary,
                server_fingerprint: "testfingerprint00000000000000000".to_string(),
                mobile_staging_root: std::env::temp_dir().join("lataif-b2-i1-staging"),
            })
        }
        async fn post(st: &Arc<AppState>, body: &str) -> (u16, serde_json::Value) {
            let app = axum::Router::new()
                .nest("/api", routes::build_api_router(st.clone(), routes::MAX_SYNC_PUSH_BODY_BYTES))
                .with_state(st.clone());
            let req = Request::builder()
                .method("POST")
                .uri("/api/sync/push")
                .header("authorization", format!("Bearer {}", self_token()))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            let res = app.oneshot(req).await.unwrap();
            let status = res.status().as_u16();
            let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
            (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
        }
        fn body(items: &[(Option<&str>, &str, &str)]) -> String {
            let changes: Vec<serde_json::Value> = items
                .iter()
                .map(|(id, rec, notes)| {
                    let data = serde_json::json!({ "id": rec, "notes": notes }).to_string();
                    let mut c = serde_json::json!({ "table_name": "products", "record_id": rec, "action": "update", "data": data });
                    if let Some(id) = id { c["change_id"] = serde_json::json!(id); }
                    c
                })
                .collect();
            serde_json::json!({ "changes": changes }).to_string()
        }

        #[tokio::test]
        async fn i1_router_bestaetigt_je_eintrag_und_meldet_konflikt_als_409() {
            let st = state();
            let (s, v) = post(&st, &body(&[(Some(A), "p1", "a"), (None, "h1", "h"), (Some(B), "p2", "b")])).await;
            assert_eq!(s, 200);
            assert_eq!(v["synced"], 3);
            assert_eq!(v["results"][0]["change_id"], A);
            assert_eq!(v["results"][0]["status"], "committed");
            assert_eq!(v["results"][1]["change_id"], serde_json::Value::Null);
            assert_eq!(v["results"][2]["server_id"], 3);
            // Verlorene Antwort: dasselbe noch einmal → nur die historische Zeile kommt neu dazu.
            let (s, v) = post(&st, &body(&[(Some(A), "p1", "a"), (Some(B), "p2", "b")])).await;
            assert_eq!(s, 200);
            assert_eq!(v["synced"], 0);
            assert_eq!(v["results"][0]["status"], "duplicate");
            assert_eq!(v["results"][1]["server_id"], 3);
            // Gleiche Kennung, anderer Inhalt.
            let vorher = st.db.lock().await.query_row("SELECT COUNT(*) FROM sync_changelog", [], |r| r.get::<_, i64>(0)).unwrap();
            let (s, v) = post(&st, &body(&[(Some("1b2c3d4e-0000-4000-8000-000000000001"), "p3", "c"), (Some(A), "p1", "ANDERS")])).await;
            assert_eq!(s, 409);
            assert_eq!(v["error"], "SYNC_CHANGE_ID_CONFLICT");
            assert_eq!(v["conflicts"], serde_json::json!([A]));
            let nachher = st.db.lock().await.query_row("SELECT COUNT(*) FROM sync_changelog", [], |r| r.get::<_, i64>(0)).unwrap();
            assert_eq!(vorher, nachher, "der Konfliktstapel schreibt nichts");
            let (s, _) = post(&st, &body(&[(Some("NICHT-UUID"), "p4", "d")])).await;
            assert_eq!(s, 400);
        }

        // B2-I2 — der Pull liefert die Kennung (operation_id) mit; historische Zeilen ohne den Schlüssel.
        #[tokio::test]
        async fn i2_pull_liefert_die_kennung_historisch_ohne_schluessel() {
            let st = state();
            let (s, _) = post(&st, &body(&[(Some(A), "p1", "a"), (None, "h1", "h")])).await;
            assert_eq!(s, 200);
            let app = axum::Router::new()
                .nest("/api", routes::build_api_router(st.clone(), routes::MAX_SYNC_PUSH_BODY_BYTES))
                .with_state(st.clone());
            let req = Request::builder()
                .method("GET")
                .uri("/api/sync/pull?since=0")
                .header("authorization", format!("Bearer {}", self_token()))
                .body(Body::empty())
                .unwrap();
            let res = app.oneshot(req).await.unwrap();
            assert_eq!(res.status().as_u16(), 200);
            let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            let ch = v["changes"].as_array().unwrap();
            assert_eq!(ch.len(), 2);
            assert_eq!(ch[0]["change_id"], A);
            assert!(ch[1].get("change_id").is_none(), "historisch: kein Schlüssel, keine erfundene Kennung");
        }
    }

    mod runtime {
        use super::db_q;
        use crate::sync::{auth, primary, routes, AppState};
        use axum::body::Body;
        use axum::http::Request;
        use std::sync::Arc;
        use tokio::sync::Mutex;
        use tower::util::ServiceExt; // Router::oneshot

        const SECRET: &str = "runtime-integration-secret";
        const MAX: usize = routes::MAX_SYNC_PUSH_BODY_BYTES;

        fn state(primary: primary::State) -> Arc<AppState> {
            Arc::new(AppState {
                db: Mutex::new(db_q()), // sync_changelog + sync_cutover_state + sync_change_quarantine
                jwt_secret: SECRET.to_string(),
        // LEGACY-SYNC-RETIRED — das Selbst-Token dieses Serverlaufs: nur mit ihm spiegelt der eigene
        // Prozess noch; jedes normale Anmelde-Token bekommt LEGACY_SYNC_DISABLED.
        self_token: Some(self_token()),
                frontend_db_path: std::path::PathBuf::from("runtime-test-frontend.db"),
                data_root: crate::data_root::DataRoot::for_test(std::env::temp_dir().join("lataif-routes-test-root")),
                primary_state: primary,
                server_fingerprint: "testfingerprint00000000000000000".to_string(),
                mobile_staging_root: std::env::temp_dir().join("lataif-routes-test-staging"),
            })
        }
        // Replicate the PRODUCTION composition: build_api_router nested under /api (as SyncServer::start
        // does), so requests hit the real `/api/sync/push` path with the real layer order. Only the
        // body-limit value differs from production; the router construction is identical.
        fn router(state: Arc<AppState>, body_limit: usize) -> axum::Router {
            axum::Router::new()
                .nest("/api", routes::build_api_router(state.clone(), body_limit))
                .with_state(state)
        }
        fn token() -> String {
            auth::create_token("u", "tenant-1", "branch-main", "owner", SECRET).unwrap()
        }
        // LEGACY-SYNC-RETIRED — nur der eigene Prozess des Primary darf noch spiegeln: das Selbst-Token
        // DIESES Serverlaufs (einmal gemuenzt, im Zustand hinterlegt). Die Vertragsmatrix unten laeuft
        // deshalb mit ihm; ein normales Anmelde-Token (`token()`) ist `LEGACY_SYNC_DISABLED`.
        fn self_token() -> String {
            static T: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            T.get_or_init(|| auth::create_token(crate::sync::reauthorize::SELF_PRINCIPAL_ID, "tenant-1", "branch-main", "owner", SECRET).unwrap()).clone()
        }
        fn req(token: Option<&str>, content_type: Option<&str>, body: Vec<u8>) -> Request<Body> {
            let mut b = Request::builder().method("POST").uri("/api/sync/push");
            if let Some(t) = token {
                b = b.header("authorization", format!("Bearer {t}"));
            }
            if let Some(c) = content_type {
                b = b.header("content-type", c);
            }
            b.body(Body::from(body)).unwrap()
        }
        // A VALID products-insert push padded to EXACTLY `target` bytes (`notes` is a real column, so
        // padding it keeps the payload legitimate → the handler accepts an under/at-limit body).
        fn valid_push_of_size(target: usize) -> Vec<u8> {
            let prefix = r#"{"changes":[{"table_name":"products","record_id":"p1","action":"insert","data":"{\"id\":\"p1\",\"branch_id\":\"b\",\"category_id\":\"c\",\"brand\":\"X\",\"name\":\"Y\",\"purchase_price\":1,\"notes\":\""#;
            let suffix = r#"\"}"}]}"#;
            let overhead = prefix.len() + suffix.len();
            let pad = target.saturating_sub(overhead);
            format!("{prefix}{}{suffix}", "a".repeat(pad)).into_bytes()
        }
        async fn count(state: &Arc<AppState>, table: &str) -> i64 {
            let db = state.db.lock().await;
            db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap()
        }
        async fn activity_marks(state: &Arc<AppState>) -> i64 {
            let db = state.db.lock().await;
            db.query_row(
                "SELECT COUNT(*) FROM sync_cutover_state WHERE legacy_activity_after_attestation = 1",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0)
        }
        // §7/§8 — an AppState whose cutover row is ARMED (owner has attested): state
        // `ready_for_protocol_activation`, `current_attestation_id` set. `record_legacy_activity` is live
        // here, so a SUCCESSFUL push through the router invalidates readiness in the same transaction
        // (state → activation_blocked, flag → 1) — and a REJECTED push must leave ALL of it untouched, a
        // real proof the apply path was never entered. `primary` lets B3A5 build an armed READ-ONLY
        // server too, so the write-gate 403 path runs over the same armed row. Same quarantine table as
        // `state()`.
        fn armed_with(primary: primary::State) -> Arc<AppState> {
            let conn = super::db_with_attestation();
            conn.execute_batch(crate::sync::migrations::V0009_SYNC_SCHEMA_AND_QUARANTINE.up_sql)
                .unwrap();
            Arc::new(AppState {
                db: Mutex::new(conn),
                jwt_secret: SECRET.to_string(),
        // LEGACY-SYNC-RETIRED — das Selbst-Token dieses Serverlaufs: nur mit ihm spiegelt der eigene
        // Prozess noch; jedes normale Anmelde-Token bekommt LEGACY_SYNC_DISABLED.
        self_token: Some(self_token()),
                frontend_db_path: std::path::PathBuf::from("runtime-test-frontend.db"),
                data_root: crate::data_root::DataRoot::for_test(std::env::temp_dir().join("lataif-routes-test-root")),
                primary_state: primary,
                server_fingerprint: "testfingerprint00000000000000000".to_string(),
                mobile_staging_root: std::env::temp_dir().join("lataif-routes-test-staging"),
            })
        }
        fn armed_state() -> Arc<AppState> {
            armed_with(primary::State::Primary)
        }
        // §2/§7 (B3A5) — the FULL cutover-state snapshot for a before==after non-mutation proof: the
        // changelog + quarantine counts, PLUS the exact sync_cutover_state row for the token's
        // tenant/branch — `state`, the `legacy_activity_after_attestation` flag, the
        // `last_legacy_activity_at` timestamp, and `current_attestation_id`. `cutover` is `None` when no
        // cutover row exists (a bare db_q). A rejected router request must leave ALL of this byte-
        // identical; in particular it must NEVER flip `state` to `activation_blocked`.
        #[derive(Debug, PartialEq, Clone)]
        struct Snapshot {
            changelog: i64,
            quarantine: i64,
            // (state, legacy_activity_after_attestation, last_legacy_activity_at, current_attestation_id)
            cutover: Option<(String, i64, Option<String>, Option<String>)>,
        }
        async fn snapshot(state: &Arc<AppState>) -> Snapshot {
            use rusqlite::OptionalExtension;
            let db = state.db.lock().await;
            let changelog: i64 =
                db.query_row("SELECT COUNT(*) FROM sync_changelog", [], |r| r.get(0)).unwrap();
            let quarantine: i64 = db
                .query_row("SELECT COUNT(*) FROM sync_change_quarantine", [], |r| r.get(0))
                .unwrap();
            let cutover = db
                .query_row(
                    "SELECT state, legacy_activity_after_attestation, last_legacy_activity_at, \
                     current_attestation_id FROM sync_cutover_state \
                     WHERE tenant_id='tenant-1' AND branch_id='branch-main'",
                    [],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, Option<String>>(2)?,
                            r.get::<_, Option<String>>(3)?,
                        ))
                    },
                )
                .optional()
                .unwrap();
            Snapshot { changelog, quarantine, cutover }
        }
        // A products-insert push whose ENVELOPE is well-formed but whose inner `data` string carries a
        // DUPLICATE key (`id` twice). The envelope dup scanner does not see keys inside a string value,
        // so this is refused only by per-change payload validation → SYNC_PAYLOAD_DUPLICATE_KEY → 400.
        fn inner_dup_body() -> Vec<u8> {
            br#"{"changes":[{"table_name":"products","record_id":"p1","action":"insert","data":"{\"id\":\"p1\",\"id\":\"p2\"}"}]}"#.to_vec()
        }
        // An ENVELOPE-level duplicate key (`action` twice), refused by the raw dup scanner → 400.
        fn envelope_dup_body() -> Vec<u8> {
            br#"{"changes":[{"table_name":"products","record_id":"p1","action":"insert","action":"update","data":"{}"}]}"#.to_vec()
        }

        // §4 — R1 under / R2 exactly-at / R3 one-byte-over, through the REAL router with a 1024-byte
        // limit. R3 is 413 with NO side effect (no changelog, no quarantine, no activity mark).
        #[tokio::test]
        async fn body_limit_boundary() {
            const LIMIT: usize = 1024;

            // R1 — just under the limit → accepted.
            let s1 = state(primary::State::Primary);
            let r1 = router(s1.clone(), LIMIT)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(LIMIT - 1)))
                .await
                .unwrap();
            assert_eq!(r1.status().as_u16(), 200, "R1 under-limit valid push is accepted");
            assert_eq!(count(&s1, "sync_changelog").await, 1, "R1 wrote exactly one changelog row");

            // R2 — exactly at the limit → accepted (DefaultBodyLimit rejects only when EXCEEDED).
            let s2 = state(primary::State::Primary);
            let r2 = router(s2.clone(), LIMIT)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(LIMIT)))
                .await
                .unwrap();
            assert_eq!(r2.status().as_u16(), 200, "R2 exactly-at-limit valid push is accepted");
            assert_eq!(count(&s2, "sync_changelog").await, 1);

            // R3 — one byte over → 413, and NOTHING happened server-side.
            let s3 = state(primary::State::Primary);
            let r3 = router(s3.clone(), LIMIT)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(LIMIT + 1)))
                .await
                .unwrap();
            assert_eq!(r3.status().as_u16(), 413, "R3 over-limit → 413 Payload Too Large");
            assert_eq!(count(&s3, "sync_changelog").await, 0, "R3: no changelog row (handler never ran)");
            assert_eq!(count(&s3, "sync_change_quarantine").await, 0, "R3: no quarantine row");
            assert_eq!(activity_marks(&s3).await, 0, "R3: no legacy-activity mark, no partial transaction");
        }

        // §4 note — axum's DefaultBodyLimit enforces the limit on the STREAMED bytes as the body is
        // read (http_body_util::Limited), NOT on a Content-Length pre-check. Proof: a body whose
        // declared length is small but whose actual stream exceeds the limit is still rejected. So
        // the boundary test above already exercises during-read enforcement; there is no separate
        // "Content-Length says OK but stream overflows" bypass to guard.
        #[tokio::test]
        async fn body_limit_enforced_during_read_not_by_content_length() {
            const LIMIT: usize = 64;
            let s = state(primary::State::Primary);
            // 200 bytes of body → far over the 64-byte limit → 413 while reading.
            let r = router(s.clone(), LIMIT)
                .oneshot(req(Some(&self_token()), Some("application/json"), vec![b'a'; 200]))
                .await
                .unwrap();
            assert_eq!(r.status().as_u16(), 413, "an over-limit body is rejected as it streams in");
            assert_eq!(count(&s, "sync_changelog").await, 0);
        }

        // §5 — the auth matrix through the REAL router. EVERY unauthenticated or bad-token variant is
        // 401 at the auth route_layer, BEFORE the handler, the body extractor (body limit) and the dup
        // scanner. So no unauthenticated request can write a changelog row, quarantine anything, mark
        // legacy activity, or even make the server buffer/scan its body. The A2 and A4 assertions carry
        // the sharp edges: A2 is 401 NOT 400 (a 400 would mean the dup scanner ran, i.e. the handler was
        // reached); A4 is 401 NOT 413 (auth precedes body extraction, so the oversized body is never
        // buffered — stronger than a 413 after buffering).
        #[tokio::test]
        async fn auth_matrix() {
            let cases: &[(&str, Option<&str>, Vec<u8>, usize)] = &[
                ("A1 valid body, no auth", None, valid_push_of_size(300), MAX),
                ("A2 dup-key body, no auth", None, envelope_dup_body(), MAX),
                ("A3 large under-limit, no auth", None, valid_push_of_size(900), 1024),
                ("A4 over-limit body, no auth", None, vec![b'a'; 4096], 1024),
                ("A5 invalid token", Some("not.a.valid.jwt"), valid_push_of_size(300), MAX),
            ];
            for (label, tok, body, limit) in cases {
                let s = state(primary::State::Primary);
                let before = snapshot(&s).await;
                let r = router(s.clone(), *limit)
                    .oneshot(req(*tok, Some("application/json"), body.clone()))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 401, "{label} → 401 at the auth layer");
                assert_ne!(r.status().as_u16(), 400, "{label}: dup scanner NOT reached");
                assert_ne!(r.status().as_u16(), 413, "{label}: body NOT buffered (auth precedes body limit)");
                assert_eq!(snapshot(&s).await, before, "{label}: DB untouched (no write/quarantine/mark)");
            }
        }

        // ── CENTRAL-C4 — die Autorisierung des EINEN Auftragswegs, durch den ECHTEN Router ──
        //
        // `auth_matrix` oben beweist das fuer `/sync/push`. `/api/command` ist der Weg, ueber den
        // ein zweiter Rechner GESCHAEFTSDATEN aendert; fuer ihn galt derselbe Riegel bisher nur
        // per Konstruktion (dieselbe `route_layer`), nicht per Messung. Hier wird er gemessen.
        //
        // Der Beweis ist ein DOPPELTER: die Antwort ist 401 (bzw. 400 fuer einen unbekannten
        // Namen), UND die Bruecke wurde nie gefragt. Letzteres ist der eigentliche Punkt: ohne
        // registrierten Renderer antwortet `crate::bridge::global()` mit 503 — bekaeme der
        // Handler die Anfrage ueberhaupt, saehen wir also 503 statt 401.
        fn command_req(token: Option<&str>, op: &str) -> Request<Body> {
            let body = format!(
                r#"{{"op":"{op}","commandId":"11111111-1111-4111-8111-111111111111","payload":{{}}}}"#
            );
            let mut b = Request::builder()
                .method("POST")
                .uri("/api/command")
                .header("content-type", "application/json");
            if let Some(t) = token {
                b = b.header("authorization", format!("Bearer {t}"));
            }
            b.body(Body::from(body)).unwrap()
        }

        #[tokio::test]
        async fn command_route_auth_matrix() {
            // Ein Token, das mit einem FREMDEN Geheimnis signiert wurde — die haeufigste echte
            // Verwechslung (zweiter Server, alte Installation) und der gefaehrlichste Fall.
            let foreign = auth::create_token("u", "tenant-1", "branch-main", "owner", "a-different-secret").unwrap();
            // Ein Token, das bereits abgelaufen ist.
            let expired = {
                use jsonwebtoken::{encode, EncodingKey, Header};
                #[derive(serde::Serialize)]
                struct C<'a> { sub: &'a str, tenant_id: &'a str, branch_id: &'a str, role: &'a str, exp: usize }
                let past = (chrono::Utc::now() - chrono::Duration::days(1)).timestamp() as usize;
                encode(
                    &Header::default(),
                    &C { sub: "u", tenant_id: "tenant-1", branch_id: "branch-main", role: "owner", exp: past },
                    &EncodingKey::from_secret(SECRET.as_bytes()),
                )
                .unwrap()
            };

            let cases: &[(&str, Option<String>)] = &[
                ("C1 no authorization header at all", None),
                ("C2 a token that is not a token", Some("not.a.valid.jwt".to_string())),
                ("C3 a token signed with a foreign secret", Some(foreign)),
                ("C4 an expired token", Some(expired)),
                ("C5 an empty bearer value", Some(String::new())),
            ];
            for (label, tok) in cases {
                let s = state(primary::State::Primary);
                let before = snapshot(&s).await;
                let r = router(s.clone(), MAX)
                    .oneshot(command_req(tok.as_deref(), "invoices.create"))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 401, "{label} → 401 at the auth layer");
                assert_ne!(
                    r.status().as_u16(),
                    503,
                    "{label}: the handler was NEVER reached (503 would mean it asked the bridge)"
                );
                assert_eq!(snapshot(&s).await, before, "{label}: DB untouched");
            }
        }

        // Die Statusabfrage hinter derselben Anmeldung wie der Auftrag: ohne gueltigen Ausweis 401, die DB bleibt unberuehrt.
        #[tokio::test]
        async fn command_status_route_needs_a_login() {
            for (label, tok) in [("no header", None), ("not a token", Some("not.a.valid.jwt"))] {
                let s = state(primary::State::Primary);
                let before = snapshot(&s).await;
                let mut b = Request::builder().method("POST").uri("/api/command/status").header("content-type", "application/json");
                if let Some(t) = tok { b = b.header("authorization", format!("Bearer {t}")); }
                let body = Body::from(r#"{"commandId":"11111111-1111-4111-8111-111111111111","payload":{}}"#);
                let r = router(s.clone(), MAX).oneshot(b.body(body).unwrap()).await.unwrap();
                assert_eq!(r.status().as_u16(), 401, "{label} → 401 at the auth layer");
                assert_eq!(snapshot(&s).await, before, "{label}: DB untouched");
            }
        }

        // Und mit GUELTIGER Anmeldung: kein Name — freigegeben oder nicht — erreicht ohne Renderer
        // eine Geschaeftswirkung.
        //
        // GEMESSEN und hier festgehalten: `command_execute` fragt ZUERST, ob es ueberhaupt einen
        // Renderer gibt (`bridge::global()`), und ERST DANN die Zulassungsliste. Ohne Renderer ist
        // die Antwort deshalb 503 fuer jeden Namen. Das ist keine Luecke — ein unbekannter Name
        // wird auf dem Weg zum Renderer noch zweimal abgewiesen (`dispatch` prueft `REMOTE_OPS`,
        // der Renderer seine eigene Liste) —, aber es heisst, dass diese Schicht den Unterschied
        // nicht zeigen kann. Der Beweis fuer die Liste steht deshalb dort, wo er hingehoert:
        // `bridge_tests::a_name_that_is_not_allow_listed_never_reaches_the_renderer`.
        #[tokio::test]
        async fn command_route_never_lets_a_name_through_to_business_data() {
            for op in [
                "invoiceStore.createInvoice",
                "repairs.delete",
                "invoices.delete",
                "transfers.undo_convert",
                "consignments.cancel_sale",
                "orders.cancel_with_money",
                "invoices.set_special_mark",
                "invoices.create",
                "",
            ] {
                let s = state(primary::State::Primary);
                let before = snapshot(&s).await;
                let r = router(s.clone(), MAX)
                    .oneshot(command_req(Some(&self_token()), op))
                    .await
                    .unwrap();
                assert_ne!(r.status().as_u16(), 200, "{op:?} never succeeds without a renderer");
                assert_eq!(snapshot(&s).await, before, "{op:?}: DB untouched");
            }
            // Und die Reihenfolge, die diese Beobachtung erklaert, steht so im Quelltext.
            let src = include_str!("routes.rs");
            let ready = src.find("match crate::bridge::global()").expect("readiness check");
            let allow = src.find("if !crate::bridge::REMOTE_OPS.contains(&req.op.as_str())").expect("allow-list check");
            assert!(ready < allow, "die Bereitschaft wird vor der Namensliste geprueft");
            assert!(
                src.contains("return error_response(crate::bridge::BridgeError::OpNotAllowed)"),
                "…und ein unbekannter Name faellt an der Liste, bevor er in die Warteschlange geraet"
            );
        }

        // Die Rolle des Fragenden reist als EIGENES Argument zum Renderer — nicht im Rumpf, wo ein
        // Client sie setzen koennte, und nicht in der Kennung, an der die Bindung des durablen
        // Nachweises haengt.
        #[test]
        fn the_callers_role_travels_from_the_verified_claims() {
            let src = include_str!("routes.rs");
            assert!(
                src.contains("submit_as(&identity, &claims.role"),
                "die Rolle kommt aus den geprueften Anspruechen"
            );
            assert!(src.contains("\"role\": claims.role"), "…und steht auch im Actor des Umschlags");
            let bridge = include_str!("../bridge.rs");
            assert!(
                bridge.contains("pub role: String"),
                "der Umschlag traegt sie"
            );
            let identity_block = &bridge[bridge.find("pub struct CommandIdentity").unwrap()
                ..bridge.find("pub struct CommandIdentity").unwrap() + 400];
            assert!(
                !identity_block.contains("role"),
                "aber die Kennung NICHT — sonst waere dieselbe Kennung unter anderer Rolle ein anderer Vorgang"
            );
        }

        // §6 — the primary/write-gate matrix. On a read-only (copied/restored) server EVERY push is 403,
        // and the gate runs BEFORE the dup scanner: a duplicate-key body on a read-only server is 403
        // (gate), NOT 400 (dup) — pinning gate-before-dup order behaviourally. Nothing is written.
        #[tokio::test]
        async fn primary_gate_matrix() {
            let cases: &[(&str, Vec<u8>)] = &[
                ("P1 valid push", valid_push_of_size(300)),
                ("P2 dup-key push", envelope_dup_body()),
                ("P3 max allowed push", valid_push_of_size(1024)),
            ];
            for (label, body) in cases {
                let s = state(primary::State::ReadOnly);
                let before = snapshot(&s).await;
                let r = router(s.clone(), 1024)
                    .oneshot(req(Some(&self_token()), Some("application/json"), body.clone()))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 403, "{label} on read-only → 403 (gate before dup parse)");
                assert_eq!(snapshot(&s).await, before, "{label}: DB untouched");
            }
        }

        // LEGACY-SYNC-RETIRED — ein normales Anmelde-Token (jede Rolle, auch owner) schaltet den alten
        // Zeilen-Abgleich nicht mehr frei: push UND pull antworten 403 LEGACY_SYNC_DISABLED, und die
        // Datenbank bleibt byte-gleich (auch eine gueltige Geschaefts-/Buchungszeile kommt nicht hinein).
        #[tokio::test]
        async fn legacy_sync_is_disabled_for_every_normal_login() {
            for role in ["owner", "ADMIN", "MANAGER", "SALES", "ACCOUNTANT"] {
                let user = auth::create_token("u", "tenant-1", "branch-main", role, SECRET).unwrap();
                let s = state(primary::State::Primary);
                let before = snapshot(&s).await;
                let r = router(s.clone(), 1024)
                    .oneshot(req(Some(&user), Some("application/json"), valid_push_of_size(300)))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 403, "{role}: push refused");
                let body = axum::body::to_bytes(r.into_body(), 4096).await.unwrap();
                let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(v["error"], "LEGACY_SYNC_DISABLED", "{role}: fail-closed code");
                assert_eq!(snapshot(&s).await, before, "{role}: nothing written");
                let pull = Request::builder()
                    .method("GET")
                    .uri("/api/sync/pull?since=0")
                    .header("authorization", format!("Bearer {user}"))
                    .body(Body::empty())
                    .unwrap();
                let r = router(s.clone(), 1024).oneshot(pull).await.unwrap();
                assert_eq!(r.status().as_u16(), 403, "{role}: pull refused");
            }
            // Ein altes Push-Paket mit Buchungszeilen — vom normalen Token ebenso abgewiesen.
            let user = token();
            let s = state(primary::State::Primary);
            let before = snapshot(&s).await;
            let ledger = br#"{"changes":[{"table_name":"ledger_entries","record_id":"l1","action":"insert","data":"{\"id\":\"l1\"}"}]}"#.to_vec();
            let r = router(s.clone(), 1024).oneshot(req(Some(&user), Some("application/json"), ledger)).await.unwrap();
            assert_eq!(r.status().as_u16(), 403, "old ledger push refused");
            assert_eq!(snapshot(&s).await, before, "old ledger push wrote nothing");
            // Der eigene Prozess dieses Primary spiegelt weiter (kein Fernweg).
            let r = router(s.clone(), 1024)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(300)))
                .await
                .unwrap();
            assert_eq!(r.status().as_u16(), 200, "the primary's own process still mirrors");
        }

        // §8 — one full, legitimate desktop push through the whole router (valid auth, active primary,
        // application/json, allowed table/op/fields): 200, exactly one changelog row, no quarantine. Plus
        // the legacy-activity contract: on an ARMED cutover the same successful push flips the readiness
        // invalidation flag to 1 IN THE SAME breath (record_legacy_activity), while it stays 0 on a
        // non-attested server (the normal pre-cutover case).
        #[tokio::test]
        async fn successful_desktop_push_and_activity_contract() {
            // non-attested primary → 200, one changelog row, no quarantine, NO activity mark.
            let s = state(primary::State::Primary);
            let r = router(s.clone(), MAX)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(300)))
                .await
                .unwrap();
            assert_eq!(r.status().as_u16(), 200, "valid desktop push → 200");
            assert_eq!(count(&s, "sync_changelog").await, 1, "exactly one changelog row");
            assert_eq!(count(&s, "sync_change_quarantine").await, 0, "no quarantine");
            assert_eq!(activity_marks(&s).await, 0, "no attestation → no legacy-activity mark");

            // armed primary → the same push lands AND invalidates readiness together.
            let a = armed_state();
            let ra = router(a.clone(), MAX)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(300)))
                .await
                .unwrap();
            assert_eq!(ra.status().as_u16(), 200, "valid desktop push on armed cutover → 200");
            assert_eq!(count(&a, "sync_changelog").await, 1, "one changelog row");
            assert_eq!(activity_marks(&a).await, 1, "armed attestation → legacy activity marked in the same tx");
        }

        // §3 — the content-type contract through the REAL router, on a writable primary. The restored
        // JSON content-type check accepts application/json (with or without a charset parameter) and any
        // application/*+json vendor type, and refuses a missing header, text/plain and
        // application/octet-stream with 415 — writing nothing. Every supported producer sends
        // application/json, so C1/C2 are the real-world calls; C3 proves the +json suffix; C4–C6 are the
        // refused shapes. This corrects the SILENT loosening the B3A `Bytes` switch introduced (a
        // missing content-type used to be accepted); it is now 415, matching the pre-B3A `Json` contract.
        #[tokio::test]
        async fn content_type_contract() {
            let good = valid_push_of_size(300);
            for (label, ct) in &[
                ("C1 application/json", "application/json"),
                ("C2 json + charset", "application/json; charset=utf-8"),
                ("C3 vendor +json", "application/vnd.lataif+json"),
            ] {
                let s = state(primary::State::Primary);
                let r = router(s.clone(), MAX)
                    .oneshot(req(Some(&self_token()), Some(ct), good.clone()))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 200, "{label} → accepted");
                assert_eq!(count(&s, "sync_changelog").await, 1, "{label}: one changelog row");
            }
            for (label, ct) in &[
                ("C4 missing", None),
                ("C5 text/plain", Some("text/plain")),
                ("C6 octet-stream", Some("application/octet-stream")),
            ] {
                let s = state(primary::State::Primary);
                let before = snapshot(&s).await;
                let r = router(s.clone(), MAX)
                    .oneshot(req(Some(&self_token()), *ct, good.clone()))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 415, "{label} → 415 Unsupported Media Type");
                assert_eq!(snapshot(&s).await, before, "{label}: DB untouched (no changelog/quarantine/mark)");
            }
        }

        // §4 — the full JSON route matrix through the REAL router (valid auth, active primary,
        // application/json). J1 is the only success; J2–J11 are each a 400 that rejects the WHOLE request
        // with no partial processing, no changelog row, no quarantine row and no activity mark. J8/J9 are
        // envelope duplicate keys (identical and \u-escaped-equivalent); J10 is a duplicate key inside the
        // `data` payload (caught by per-change validation, not the envelope scanner); J11 is non-UTF-8.
        #[tokio::test]
        async fn json_route_matrix() {
            // J1 — the positive control: a valid push is accepted.
            let s1 = state(primary::State::Primary);
            let r1 = router(s1.clone(), MAX)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(300)))
                .await
                .unwrap();
            assert_eq!(r1.status().as_u16(), 200, "J1 valid push → 200");
            assert_eq!(count(&s1, "sync_changelog").await, 1);

            // J9 — a \u-escaped key that DECODES to `table_name`, duplicating the literal one. Built as a
            // normal Rust string so `\\u0074` reaches the wire as the six bytes `t`.
            let j9 = "{\"changes\":[{\"table_name\":\"products\",\"\\u0074able_name\":\"users\",\"record_id\":\"p1\",\"action\":\"insert\",\"data\":\"{}\"}]}".as_bytes().to_vec();
            let bad: &[(&str, Vec<u8>)] = &[
                ("J2 empty body", b"".to_vec()),
                ("J3 whitespace only", b"   ".to_vec()),
                ("J4 malformed JSON", b"not json at all".to_vec()),
                ("J5 trailing garbage", br#"{"changes":[]}x"#.to_vec()),
                ("J6 wrong top-level struct", br#"{"foo":1}"#.to_vec()),
                ("J7 wrong envelope field types", br#"{"changes":{}}"#.to_vec()),
                ("J8 identical envelope dup key", br#"{"changes":[{"table_name":"products","table_name":"users","record_id":"p1","action":"insert","data":"{}"}]}"#.to_vec()),
                ("J9 escaped-equivalent envelope dup key", j9),
                ("J10 dup key in inner data", inner_dup_body()),
                ("J11 non-UTF-8", vec![0xff, 0xfe, 0x00, 0x01]),
            ];
            for (label, body) in bad {
                let s = state(primary::State::Primary);
                let before = snapshot(&s).await;
                let r = router(s.clone(), MAX)
                    .oneshot(req(Some(&self_token()), Some("application/json"), body.clone()))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 400, "{label} → 400, whole request rejected");
                assert_eq!(snapshot(&s).await, before, "{label}: no partial processing (DB untouched)");
            }
        }

        // §9 — the released mobile picture-uploader payloads (v0.8.23 = current, mobile_page.rs) driven
        // through the WHOLE router. The purchase_inbox INSERT the desktop never emits — the case a
        // desktop-only operation matrix would have wrongly quarantined — is accepted here, plus products
        // and repairs inserts. Each lands exactly one changelog row and NOTHING is quarantined.
        #[tokio::test]
        async fn released_mobile_through_router() {
            let mobile: &[(&str, &str, &str)] = &[
                ("purchase_inbox insert", "purchase_inbox", r#"{"id":"pi1","branch_id":"b","images":"[]","note":null,"status":"pending","created_at":"t","created_by":null}"#),
                ("products insert", "products", r#"{"id":"p1","branch_id":"b","category_id":"cat-watch","brand":"Rolex","name":"Sub","sku":null,"quantity":1,"condition":"","scope_of_delivery":"[]","purchase_date":"2026-07-18","purchase_price":100,"purchase_currency":"BHD","planned_sale_price":null,"stock_status":"in_stock","tax_scheme":"MARGIN","source_type":"OWN","notes":null,"images":"[]","image_hash":null,"attributes":"{}","created_at":"t","updated_at":"t","created_by":null}"#),
                ("repairs insert", "repairs", r#"{"id":"r1","branch_id":"b","repair_number":"REP","voucher_code":"ABCD1234","customer_id":"c1","item_brand":"X","item_model":"Y","issue_description":"broken","repair_type":"internal","status":"received","received_at":"t","images":"[]","notes":null,"created_at":"t","updated_at":"t","created_by":null}"#),
            ];
            for (label, table, data) in mobile {
                let s = state(primary::State::Primary);
                // json! serialises `data` (a &str of inner JSON) as the escaped string the `data` field
                // expects — no brace-escaping, no chance of a malformed envelope skewing the result.
                let body = serde_json::json!({
                    "changes": [{ "table_name": table, "record_id": "x", "action": "insert", "data": data }]
                })
                .to_string();
                let r = router(s.clone(), MAX)
                    .oneshot(req(Some(&self_token()), Some("application/json"), body.into_bytes()))
                    .await
                    .unwrap();
                assert_eq!(r.status().as_u16(), 200, "{label}: released mobile payload accepted (not SYNC_OPERATION_NOT_ALLOWED)");
                assert_eq!(count(&s, "sync_changelog").await, 1, "{label}: one changelog row");
                assert_eq!(count(&s, "sync_change_quarantine").await, 0, "{label}: no quarantine");
            }
        }

        // §2/§3 (B3A5) — the FULL negative router matrix, EVERY case run against an ARMED cutover row
        // (state=ready_for_protocol_activation, current_attestation_id=att-1). Each rejection leaves the
        // COMPLETE snapshot byte-identical: no changelog, no quarantine, and — the point of this slice —
        // no cutover-state change. `state` stays ready_for_protocol_activation (NEVER activation_blocked),
        // the attestation id, the activity flag and the activity timestamp are untouched. The write-gate
        // cases (P1–P3) use an armed READ-ONLY server so the 403 path runs over the same armed row; every
        // other class rejects on an armed primary after the gate. Because the row is armed, a state change
        // here would be a REAL regression (a rejected request invalidating readiness), so "unchanged" is
        // a strong proof, not a vacuous one.
        #[tokio::test]
        async fn full_cutover_nonmutation_matrix() {
            // (label, read_only, token, content_type, body, body_limit)
            struct C(&'static str, bool, Option<&'static str>, Option<&'static str>, Vec<u8>, usize);
            let dup = envelope_dup_body();
            let inner = inner_dup_body();
            let big = valid_push_of_size(300);
            let cases = vec![
                // A — auth (armed primary; 401 at the route_layer, before the handler)
                C("A1 unauth valid", false, None, Some("application/json"), big.clone(), MAX),
                C("A2 unauth dup", false, None, Some("application/json"), dup.clone(), MAX),
                C("A3 unauth large", false, None, Some("application/json"), valid_push_of_size(900), 1024),
                C("A4 unauth oversized", false, None, Some("application/json"), vec![b'a'; 4096], 1024),
                C("A5 invalid token", false, Some("x.y.z"), Some("application/json"), big.clone(), MAX),
                // P — write gate (armed READ-ONLY; 403 before dup/parse)
                C("P1 ro valid", true, Some("T"), Some("application/json"), big.clone(), 1024),
                C("P2 ro dup", true, Some("T"), Some("application/json"), dup.clone(), 1024),
                C("P3 ro max", true, Some("T"), Some("application/json"), valid_push_of_size(1024), 1024),
                // C — content-type (armed primary; 415)
                C("C4 missing ct", false, Some("T"), None, big.clone(), MAX),
                C("C5 text/plain", false, Some("T"), Some("text/plain"), big.clone(), MAX),
                C("C6 octet-stream", false, Some("T"), Some("application/octet-stream"), big.clone(), MAX),
                // J — JSON matrix (armed primary; 400)
                C("J2 empty", false, Some("T"), Some("application/json"), b"".to_vec(), MAX),
                C("J3 whitespace", false, Some("T"), Some("application/json"), b"   ".to_vec(), MAX),
                C("J4 malformed", false, Some("T"), Some("application/json"), b"not json".to_vec(), MAX),
                C("J5 trailing garbage", false, Some("T"), Some("application/json"), br#"{"changes":[]}x"#.to_vec(), MAX),
                C("J6 wrong struct", false, Some("T"), Some("application/json"), br#"{"foo":1}"#.to_vec(), MAX),
                C("J7 wrong types", false, Some("T"), Some("application/json"), br#"{"changes":{}}"#.to_vec(), MAX),
                C("J8 envelope dup", false, Some("T"), Some("application/json"), dup.clone(), MAX),
                C("J9 escaped dup", false, Some("T"), Some("application/json"), "{\"changes\":[{\"table_name\":\"products\",\"\\u0074able_name\":\"users\",\"record_id\":\"p1\",\"action\":\"insert\",\"data\":\"{}\"}]}".as_bytes().to_vec(), MAX),
                C("J10 inner dup", false, Some("T"), Some("application/json"), inner.clone(), MAX),
                C("J11 non-utf8", false, Some("T"), Some("application/json"), vec![0xff, 0xfe, 0x00, 0x01], MAX),
                // Body-limit (armed primary; 413 at Bytes extraction)
                C("BL over limit", false, Some("T"), Some("application/json"), vec![b'a'; 2048], 1024),
                C("BL stream over", false, Some("T"), Some("application/json"), vec![b'a'; 200], 64),
                // Schema (armed primary; 400/403 in apply, before record_legacy_activity + commit)
                C("S unknown table", false, Some("T"), Some("application/json"), br#"{"changes":[{"table_name":"nope_table","record_id":"r","action":"insert","data":"{}"}]}"#.to_vec(), MAX),
                C("S forbidden field", false, Some("T"), Some("application/json"), br#"{"changes":[{"table_name":"products","record_id":"p1","action":"insert","data":"{\"id\":\"p1\",\"evil_col\":1}"}]}"#.to_vec(), MAX),
                C("S disallowed op", false, Some("T"), Some("application/json"), br#"{"changes":[{"table_name":"ledger_entries","record_id":"l1","action":"delete","data":"{}"}]}"#.to_vec(), MAX),
                C("S control-plane", false, Some("T"), Some("application/json"), br#"{"changes":[{"table_name":"enrolled_devices","record_id":"r","action":"insert","data":"{}"}]}"#.to_vec(), MAX),
                C("S invalid identifier", false, Some("T"), Some("application/json"), br#"{"changes":[{"table_name":"Bad Table","record_id":"r","action":"insert","data":"{}"}]}"#.to_vec(), MAX),
            ];
            let armed_precondition =
                Some(("ready_for_protocol_activation".to_string(), 0i64, None, Some("att-1".to_string())));
            for C(label, ro, tok, ct, body, limit) in &cases {
                let s = armed_with(if *ro { primary::State::ReadOnly } else { primary::State::Primary });
                let before = snapshot(&s).await;
                assert_eq!(before.cutover, armed_precondition, "{label}: armed precondition (attested + ready)");
                let real_tok: Option<String> = match *tok {
                    None => None,
                    Some("T") => Some(self_token()),
                    Some(other) => Some(other.to_string()),
                };
                let r = router(s.clone(), *limit)
                    .oneshot(req(real_tok.as_deref(), *ct, body.clone()))
                    .await
                    .unwrap();
                let code = r.status().as_u16();
                assert!(code >= 400, "{label}: must be rejected, got {code}");
                let after = snapshot(&s).await;
                assert_eq!(after, before, "{label}: FULL cutover snapshot byte-identical (status {code})");
                assert_eq!(
                    after.cutover.as_ref().map(|c| c.0.as_str()),
                    Some("ready_for_protocol_activation"),
                    "{label}: a rejected request must NOT set state=activation_blocked"
                );
            }
        }

        // §4 (B3A5) — the positive attestation contract through the REAL router, and its exact negative.
        // Fixture: attested + readiness-capable (state=ready_for_protocol_activation,
        // current_attestation_id=att-1). A valid authorised legacy push lands one changelog row AND
        // invalidates readiness in the SAME transaction: state → activation_blocked, flag → 1, timestamp
        // set, and the attestation id is PRESERVED (record_legacy_activity records which attestation was
        // overtaken; only a re-attestation replaces it — see cutover.rs). From the SAME prepared state a
        // REJECTED push (invalid identifier / control-plane / duplicate key / disallowed operation)
        // changes NOTHING: no changelog, state stays ready_for_protocol_activation.
        #[tokio::test]
        async fn attested_push_invalidates_readiness_but_rejections_do_not() {
            // positive — a valid push blocks activation together with the changelog row.
            let s = armed_state();
            let r = router(s.clone(), MAX)
                .oneshot(req(Some(&self_token()), Some("application/json"), valid_push_of_size(300)))
                .await
                .unwrap();
            assert_eq!(r.status().as_u16(), 200, "attested valid push → 200");
            let after = snapshot(&s).await;
            assert_eq!(after.changelog, 1, "exactly one changelog row");
            assert_eq!(after.quarantine, 0, "no quarantine");
            let cut = after.cutover.expect("cutover row present");
            assert_eq!(cut.0, "activation_blocked", "readiness invalidated → activation_blocked");
            assert_eq!(cut.1, 1, "legacy_activity_after_attestation = 1");
            assert!(cut.2.is_some(), "last_legacy_activity_at set");
            assert_eq!(cut.3.as_deref(), Some("att-1"), "current_attestation_id preserved (records the overtaken attestation)");

            // negative — the SAME prepared state (fresh armed fixture each), four rejection classes, each inert.
            let rejects: &[(&str, Vec<u8>)] = &[
                ("invalid identifier", br#"{"changes":[{"table_name":"Bad Table","record_id":"r","action":"insert","data":"{}"}]}"#.to_vec()),
                ("control plane", br#"{"changes":[{"table_name":"enrolled_devices","record_id":"r","action":"insert","data":"{}"}]}"#.to_vec()),
                ("duplicate key", envelope_dup_body()),
                ("disallowed operation", br#"{"changes":[{"table_name":"ledger_entries","record_id":"l1","action":"delete","data":"{}"}]}"#.to_vec()),
            ];
            for (label, body) in rejects {
                let s = armed_state();
                let before = snapshot(&s).await;
                let r = router(s.clone(), MAX)
                    .oneshot(req(Some(&self_token()), Some("application/json"), body.clone()))
                    .await
                    .unwrap();
                assert!(r.status().as_u16() >= 400, "{label}: rejected");
                let after = snapshot(&s).await;
                assert_eq!(after.changelog, 0, "{label}: no changelog row");
                assert_eq!(after, before, "{label}: cutover state unchanged");
                assert_eq!(
                    after.cutover.as_ref().map(|c| c.0.as_str()),
                    Some("ready_for_protocol_activation"),
                    "{label}: state must stay ready_for_protocol_activation (readiness NOT invalidated by a rejected push)"
                );
            }
        }
    }
}


#[cfg(test)]
#[path = "mobile_ingress_route_tests.rs"]
mod mobile_ingress_route_tests;

// POST-PARITY R7C R3 — am Dateiende: die Quelltext-Gates oben lesen den Produktionscode bis zum ERSTEN
// `#[cfg(test)]`; ein Testmodul davor schnitte ihnen Routen und Handler ab.
#[cfg(test)]
mod command_reply_tests {
    use super::*;

    #[test]
    fn a_ledger_id_conflict_from_the_renderer_is_the_same_409_not_executed_as_the_bridge_conflict() {
        // Genau die Form, die der Renderer (`command-registry.ts`) sendet.
        let reply: crate::bridge::Reply = serde_json::from_str(
            r#"{"kind":"not_executed","code":"BRIDGE_COMMAND_ID_CONFLICT","message":"this command id is already used for a different request"}"#,
        )
        .unwrap();
        let (status, body) = command_reply_parts(reply);
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["outcome"], "not_executed");
        assert_eq!(body["error"], "BRIDGE_COMMAND_ID_CONFLICT");
        assert_eq!(body["ok"], false);
        let bridge = crate::bridge::BridgeError::CommandIdConflict;
        assert_eq!(bridge.code(), "BRIDGE_COMMAND_ID_CONFLICT");
        assert_eq!(bridge.http_status(), 409);
        assert_eq!(bridge.outcome().as_str(), "not_executed");
    }

    #[test]
    fn the_other_replies_keep_their_shape() {
        let (s, b) = command_reply_parts(crate::bridge::Reply::Ok { value: serde_json::json!({ "a": 1 }) });
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["value"]["a"], 1);
        let (s, b) = command_reply_parts(crate::bridge::Reply::BusinessError { code: "NO".into(), message: "m".into() });
        assert_eq!(s, StatusCode::CONFLICT);
        assert!(b.get("outcome").is_none(), "a business no carries no outcome");
        let (s, b) = command_reply_parts(crate::bridge::Reply::InfrastructureError { code: "X".into() });
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(b.get("outcome").is_none());
    }
}

#[cfg(test)]
mod mobile_upload_role_tests {
    use super::role_may_edit_products;

    #[test]
    fn only_the_finance_role_may_not_upload_items_from_the_phone() {
        for r in ["ADMIN", "owner", "MANAGER", "manager", "SALES", "sales", "viewer"] {
            assert!(role_may_edit_products(r), "{r} has products.edit");
        }
        for r in ["ACCOUNTANT", "backoffice", " backoffice "] {
            assert!(!role_may_edit_products(r), "{r} has no products.edit");
        }
    }
}

#[cfg(test)]
mod command_status_tests {
    use super::command_status_lookup;

    fn ledger() -> (std::path::PathBuf, rusqlite::Connection) {
        let dir = std::env::temp_dir().join(format!("lataif-cmd-status-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("lataif.db");
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE remote_command_ledger (command_id TEXT PRIMARY KEY, tenant_id TEXT, branch_id TEXT, user_id TEXT,
               op TEXT, payload_hash TEXT, status TEXT, result_json TEXT, error_code TEXT, error_message TEXT, protocol INTEGER, created_at TEXT);
             INSERT INTO remote_command_ledger VALUES ('ok-1','t','b','u','products.update','h1','completed','{}',NULL,NULL,1,'now');
             INSERT INTO remote_command_ledger VALUES ('no-1','t','b','u','products.update','h2','rejected',NULL,'NOPE','not allowed',1,'now');",
        )
        .unwrap();
        (path, conn)
    }

    #[test]
    fn it_reports_only_what_the_ledger_proves() {
        let (path, _conn) = ledger();
        let ask = |id: &str, user: &str, hash: &str| command_status_lookup(&path, "t", "b", user, id, hash).unwrap();
        assert_eq!(ask("ok-1", "u", "h1")["state"], "completed");
        let no = ask("no-1", "u", "h2");
        assert_eq!(no["state"], "rejected");
        assert_eq!(no["code"], "NOPE");
        assert_eq!(no["message"], "not allowed");
        assert_eq!(ask("unbekannt", "u", "h1")["state"], "absent");
        // Dieselbe Kennung mit anderem Inhalt, und die Kennung eines anderen Absenders.
        assert_eq!(ask("ok-1", "u", "anders")["state"], "conflict");
        assert_eq!(ask("ok-1", "fremd", "h1")["state"], "absent");
    }

    #[test]
    fn an_unreadable_file_is_no_statement_about_the_command() {
        let dir = std::env::temp_dir().join(format!("lataif-cmd-status-{}", uuid::Uuid::new_v4()));
        assert!(command_status_lookup(&dir.join("fehlt.db"), "t", "b", "u", "x", "h").is_none());
    }
}
