use axum::{response::Html, Router};
use mdns_sd::{ServiceDaemon, ServiceInfo};

/// Der Router, den die Produktion wirklich ausliefert — als Funktion, damit ein Test genau
/// diesen fahren kann und nicht eine Nachbildung. Die Reihenfolge der Layer gehoert zum
/// Vertrag: die Auslieferungsregel (`no_store_if_absent`) sitzt ueber allen Routen und laesst
/// eine Route, die ihre eigene Cache-Angabe macht, in Ruhe.
pub(crate) fn build_app_router(state: std::sync::Arc<AppState>, cors: CorsLayer) -> Router {
    Router::new()
        .nest("/api", routes::build_api_router(state.clone(), routes::MAX_SYNC_PUSH_BODY_BYTES))
        .route("/mobile", axum::routing::get(serve_mobile_page))
        .route("/zxing-wasm.js", axum::routing::get(serve_zxing_wasm_js))
        .route("/zxing_reader.wasm", axum::routing::get(serve_zxing_wasm))
        .route("/", axum::routing::get(serve_root))
        .layer(axum::middleware::from_fn(routes::no_store_if_absent))
        .layer(cors)
        .with_state(state)
}
async fn serve_mobile_page() -> Html<&'static str> {
    Html(mobile_page::MOBILE_HTML)
}

// zxing-wasm (WebAssembly-Barcode-Decoder, zuverlaessiger als JS-ZXing, auch iOS)
// lokal ausliefern: JS-Glue + .wasm-Binary. Kein CDN noetig (offline-LAN-tauglich).
async fn serve_zxing_wasm_js() -> impl axum::response::IntoResponse {
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "application/javascript; charset=utf-8",
        )],
        include_str!("zxing-wasm.js"),
    )
}
async fn serve_zxing_wasm() -> impl axum::response::IntoResponse {
    (
        [(axum::http::header::CONTENT_TYPE, "application/wasm")],
        include_bytes!("zxing_reader.wasm").as_slice(),
    )
}

// v0.4.1 — "/" zeigt eine neutrale Landing-Seite, NICHT die Mobile-Capture.
// So landet niemand am Counter versehentlich in der Mobile-Version; die
// Capture-Seite ist ausschliesslich unter /mobile erreichbar.
async fn serve_root() -> Html<&'static str> {
    Html(mobile_page::ROOT_HTML)
}
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::{sync::Mutex, task::JoinHandle};
use tower_http::cors::{Any, CorsLayer};

/// MOBILE-I1B §1 — the shared AI-identify contract, Rust side. Reads the SAME
/// `identify-contract.json` the desktop client imports; a fingerprint test fails the build if the
/// two prompt assemblies ever differ.
pub mod ai_identify;
/// MOBILE-I1C §1-§3 — server-side execution of that contract for `/api/ai/identify`. Reads the
/// OpenAI key on THIS machine, never returns or logs it, and filters the answer down to the shared
/// allow-list so no price or quantity can reach the mobile form.
pub mod ai_route;
pub mod ai_usage;
pub mod auth;
/// M6-B2C — authority certificates and host transfer. INACTIVE: no route consults them.
pub mod authority;
/// M6-B2C3 — `canonical_bytes_v1`: the only byte layout we sign or authenticate.
pub mod canonical;
/// M6-B2A4 — server owner provisioning; kills the shipped `admin`/`admin` default.
pub mod credentials;
pub mod db;
/// M6-B2A — stable per-install device identity (`sync_install_id.key`).
pub mod install_id;
/// M6-B1 — additive, inactive protocol migrations for the embedded server DB.
pub mod migrations;
pub mod mobile_field_schema;
pub mod mobile_page;
pub mod models;
/// M6-B2A — explicit static primary: role resolution, legacy migration, write gate.
pub mod primary;
/// M6-B2B — encrypted tenant-root recovery bundle (Argon2id + AES-256-GCM). INACTIVE.
pub mod reauthorize;
pub mod recovery;
/// M6-B2BC1 §1 — audit of the recovery entry path. Tests only; no production code.
/// MOBILE-I1 — read-only product lookup, relevance search and media-key resolution against the
/// business database. The single place a product JSON is built, so scan and search cannot drift.
pub mod product_query;

/// v0.8.49 — der Auslieferungsvertrag (Cache-Regeln) auf dem echten Produktions-Router.
#[cfg(test)]
mod delivery_cache_tests;
pub mod recovery_entry;
pub mod routes;
pub mod secret;
/// MOBILE-I1 — the one stock-check contract. Mobile (`/api/stock-checks`) and Desktop (Tauri
/// command) both write through this module into the same `stock_checks` table; nothing here can
/// reach `products`, which is opened read-only and only to prove scope.
pub mod stock_check;
/// M6-B2DE1 §3 — the single source of truth for which tables the business sync may touch.
pub mod sync_policy;
/// M6-B3A §3 — the canonical business-schema allowlist (tables + per-table fields), read from the
/// same manifest the TS client imports. The full table + field allowlist and payload validation.
pub mod sync_schema;
/// M6-B3B1 — the server-authoritative CAS engine (revision model, base_revision CAS, operation_id
/// idempotency, conflict envelope, tombstones). INACTIVE: reachable only from internal Rust + tests;
/// no route, pull path or cutover step consults it.
pub mod cas_engine;
/// M6-B3B2 / MEDIA-04A-3B2C4B1 — the versioned operation protocol (V2) binding CAS + operation
/// identity + atomic changelog/audit. INACTIVE: reachable only from internal Rust + tests; no route,
/// pull path, cutover step or mobile client consults it.
pub mod operation_protocol;
/// MOBILE-04B2A1 — durable server-side mobile upload inbox + staging core. INACTIVE: no route
/// registers it, `/mobile` does not call it, and it never hands off to createProductWithMedia.
pub mod mobile_upload;
/// CENTRAL-C3C — die neutrale Zwischenablage fuer Bilder eines zweiten Rechners.
pub mod media_staging;
/// CENTRAL-C3C FINAL — die Ablage-Route ueber den ECHTEN Routenbaum: Anmeldung und Eigentum.
#[cfg(test)]
mod staging_route_tests;
/// MOBILE-04B2A3 — the canonical runtime-scope binding SSOT (v0014): an explicit, owner-configured
/// (tenant, branch) → install binding + the RuntimeScopeEvidence the JS gate checks against the
/// active auth/DB scope. The read command is registered; the owner-gated configure command is NOT
/// (no dedicated secure owner dialog exists yet), so no binding can be created at runtime and the
/// mobile pipeline stays blocked. No route, no sync.
pub mod mobile_runtime_scope;
/// M6-B2E — legacy inventory, owner attestation, cutover readiness. INACTIVE.
pub mod cutover;
/// M6-B2D — the device's own cryptographic identity + enrollment. INACTIVE.
pub mod device;
/// M6-B2C4 — root custody and the two-phase authority transfer. INACTIVE.
pub mod transfer;
/// M6-B2C5 §4–§9 — the cross-host end-to-end proof. Tests only; no production code.
///
/// Separate from `transfer`'s own suite because it tests a different thing: not what the
/// state machine decides, but what survives two real machines and real restarts. It uses
/// files on disk where the other uses in-memory databases — which is the only way a
/// "survives a crash" claim can mean anything.
#[cfg(test)]
mod transfer_e2e;
/// M6-B2B — tenant trust root: private Ed25519 key file + public record. INACTIVE.
pub mod trust_root;

const MDNS_SERVICE: &str = "_lataif-sync._tcp.local.";
// HTTPS-Port fuer die Mobile-Seite (Live-Kamera am Handy braucht secure context).
const HTTPS_PORT: u16 = 3443;

// POST-RELEASE-SERVER — structured start-failure codes. The JS autostart classifies a TRANSIENT
// bind conflict (an outgoing instance has not yet released the port after a relaunch → retry)
// apart from a PERMANENT bind failure (surface, do not retry) via these stable tokens, never via
// an OS-locale-dependent error string. `AddrInUse` is the only transient we retry.
pub const ERR_SERVER_ADDR_IN_USE: &str = "SYNC_SERVER_ADDR_IN_USE";
pub const ERR_SERVER_BIND_FAILED: &str = "SYNC_SERVER_BIND_FAILED";

pub struct AppState {
    pub db: Mutex<rusqlite::Connection>,
    pub jwt_secret: String,
    /// CENTRAL-C4 FINAL 2 — das EINE Selbst-Token, das dieser Serverlauf ausgestellt hat.
    ///
    /// `self-desktop` hat bewusst keine Zeile in `users`; ohne diese Bindung waere der Name
    /// allein der Ausweis, und ein beliebiges gueltig signiertes Token mit `sub="self-desktop"`
    /// (etwa aus einer `users`-Zeile, die jemand so benennt) bekaeme den internen Bypass.
    /// Verglichen wird deshalb der WERT: ihn kann nur dieser Prozess erzeugen — er entsteht aus
    /// dem Installationsgeheimnis und verlaesst ihn nur zum eigenen Renderer.
    pub self_token: Option<String>,
    /// Pfad zur Frontend-DB (lataif.db) im selben app_data_dir. Der Mobile-"Check Item"-
    /// Lookup liest Produkte direkt aus deren `products`-Tabelle (read-only) — die ist die
    /// SSOT mit aktuellem, vollstaendigem Bild. Der Sync-Changelog verliert teils Bilder.
    pub frontend_db_path: std::path::PathBuf,
    /// M6-B2A — the effective role this server was started with, resolved ONCE at start
    /// from `primary_host_config` + the install-id file. The write gate reads it; it never
    /// changes while the server runs (a role change goes through an explicit command,
    /// which restarts the server).
    pub primary_state: primary::State,
    /// DATA-ROOT-I1 — the ONE resolved data root, so a route never has to reconstruct it. The mobile
    /// media route and the AI-key lookup used to derive it as `frontend_db_path.parent()`: correct
    /// today, but a second answer that would not follow the root if the definition ever changed.
    pub data_root: crate::data_root::DataRoot,
    /// SYNC-SAFETY-A1 — the PUBLIC name of this installation, derived once at start from the
    /// install id (never the id itself). A client records its pull progress against this name,
    /// so a changed address is not mistaken for a changed server — and a genuinely different
    /// server can never be handed a foreign cursor.
    pub server_fingerprint: String,
    /// MOBILE-04B2A8-I1 — the controlled staging root the authenticated mobile upload ingress
    /// (`/api/mobile/upload` → `accept_upload`) publishes image bytes into. MUST be the SAME directory
    /// the desktop worker's claim/prepare reads from (`AppHandleState.mobile_staging_root`), so a job
    /// staged over HTTP is later found by prepare. Derived identically: `<app_data_dir>/mobile-upload-staging`.
    pub mobile_staging_root: std::path::PathBuf,
}

pub struct SyncServer {
    /// DATA-ROOT-I1 — the resolved data root, handed in at construction. The server used to answer
    /// "where is the data?" with `db_path.parent()`, which quietly made "the server DB sits
    /// directly in the data root" a load-bearing assumption that nothing stated and nothing
    /// checked. Now the root is the input and the DB path is derived from it.
    pub data_root: crate::data_root::DataRoot,
    pub port: u16,
    pub running: Mutex<bool>,
    pub shutdown_tx: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    pub handle: Mutex<Option<JoinHandle<()>>>,
    pub mdns: Mutex<Option<ServiceDaemon>>,
    pub db_path: PathBuf,
    /// Plan §LAN-Sync §Self-Token: beim Server-Start automatisch generierter
    /// JWT mit Owner-Claims, damit der Desktop direkt gegen seinen eigenen
    /// Server pullen kann ohne expliziten Login. Wird per Tauri-Command an
    /// das JS-Frontend ausgeliefert (autoLanSetup speichert es als Sync-Token).
    pub self_token: Mutex<Option<String>>,
    /// HTTPS-Serve-Task (Mobile-Live-Kamera braucht secure context), separater Port.
    pub https_handle: Mutex<Option<JoinHandle<()>>>,
}

impl SyncServer {
    pub fn new(data_root: crate::data_root::DataRoot, port: u16) -> Self {
        let db_path = data_root.sync_server_db();
        Self {
            data_root,
            port,
            running: Mutex::new(false),
            shutdown_tx: Mutex::new(None),
            handle: Mutex::new(None),
            mdns: Mutex::new(None),
            db_path,
            self_token: Mutex::new(None),
            https_handle: Mutex::new(None),
        }
    }

    pub async fn start(&self) -> Result<String, String> {
        let mut running = self.running.lock().await;
        if *running {
            return Ok(format!("Server already running on port {}", self.port));
        }

        let conn = db::init_database(&self.db_path).map_err(|e| format!("DB init failed: {e}"))?;

        // M6-B2A — the role gate. A server only listens because this installation was
        // EXPLICITLY configured as primary; a discovery timeout can no longer promote
        // anyone. Resolved before anything binds a port.
        let install_id = install_id::load_or_create(&self.db_path)
            .map_err(|e| format!("Install id unavailable: {e}"))?;
        let config = primary::load_config(&conn, "tenant-1", "branch-main")
            .map_err(|e| format!("Primary config unreadable: {e}"))?;
        let state = primary::resolve_state(config.as_ref(), &install_id);
        if !state.should_serve() {
            // client / unconfigured: no writing server, ever. Not an error the user must
            // fix — it is the correct state for a non-host device.
            return Err(format!(
                "{}: this installation is '{}' and does not run a sync server",
                primary::ERR_PRIMARY_NOT_CONFIGURED,
                state.as_str()
            ));
        }
        // M6-B2A4 — a server with no provisioned owner binds NO port at all.
        //
        // Not merely "login would fail": until an owner password exists, this machine has
        // no way to tell its owner from anyone else on the network, so it has no business
        // offering a sync surface. Checked before the port, like the role gate above.
        // Local business in `lataif.db` is unaffected — this only withholds LAN sync.
        if !credentials::owner_credentials_ready(&conn) {
            return Err(format!(
                "{}: set a server owner password in Settings → Sync before starting the LAN server",
                primary::ERR_OWNER_PROVISIONING_REQUIRED
            ));
        }

        if state == primary::State::ReadOnly {
            // The recorded binding belongs to a different installation — a copied or
            // restored server DB. Serve reads, refuse sync writes, change nothing.
            eprintln!(
                "[sync] {} — server DB is bound to another installation; starting READ-ONLY (install {})",
                primary::ERR_INSTANCE_ID_MISMATCH,
                install_id::redact(&install_id)
            );
        }

        // Fail-closed, persisted per-install secret — no silent hard-coded default.
        // An explicit env override is honoured for tests/dev (see sync::secret); the
        // known dev default is rejected unless LATAIF_ALLOW_DEV_JWT_SECRET=1.
        let jwt_secret = secret::load_or_create_sync_secret(&self.db_path)
            .map_err(|e| format!("Sync JWT secret init failed: {e}"))?;

        // Plan §LAN-Sync §Self-Token: JWT für die lokale Desktop-Instanz generieren.
        // Default-Claims passen zu single-tenant single-branch Deployments — wenn
        // der User später Multi-Tenant aktiviert, kann er einen normalen Login machen
        // (überschreibt den Self-Token via setSyncConfig).
        let self_token = auth::create_token(
            "self-desktop",
            "tenant-1",
            "branch-main",
            "owner",
            &jwt_secret,
        )
        .map_err(|_| "Self-token generation failed".to_string())?;
        let self_token_value = self_token.clone();
        *self.self_token.lock().await = Some(self_token);

        // DATA-ROOT-I1 — both paths come from the one resolved root, exactly like the desktop
        // worker's. They used to be re-derived here from `db_path.parent()`, which was a second
        // answer that happened to agree; now there is nothing to disagree about.
        let frontend_db_path = self.data_root.business_db();
        // MOBILE-04B2A8-I1 — MUST be the SAME staging root the desktop worker uses
        // (`AppHandleState.mobile_staging_root`), so a job staged over HTTP is later found by prepare.
        let mobile_staging_root = self.data_root.mobile_staging_root();
        let _ = std::fs::create_dir_all(&mobile_staging_root);

        let app_state = Arc::new(AppState {
            db: Mutex::new(conn),
            jwt_secret,
            self_token: Some(self_token_value),
            frontend_db_path,
            data_root: self.data_root.clone(),
            primary_state: state,
            server_fingerprint: install_id::public_fingerprint(&install_id),
            mobile_staging_root,
        });
        let state = app_state;

        let cors = CorsLayer::new()
            .allow_origin(Any)
            .allow_methods(Any)
            .allow_headers(Any);
        // M6-B3A3 §3 — the 50 MB raw push-body limit now lives INSIDE build_api_router (applied to the
        // /api routes, before the auth route_layer), so production and the runtime integration test
        // share the EXACT same router construction + layer order — only the limit value differs.
        let app = build_app_router(state, cors);
        let https_app = app.clone();

        let addr = format!("0.0.0.0:{}", self.port);
        // POST-RELEASE-SERVER — classify the bind failure so the JS autostart can distinguish a
        // transient port-still-held (retry) from a permanent failure (surface). We do NOT set
        // SO_REUSEADDR: on Windows it would let a SECOND process bind the SAME port alongside a
        // live server (listener hijack / two writable servers), which is exactly what the
        // single-primary contract forbids. Waiting for the old socket to be released (retry) is
        // the correct recovery; if another instance still holds it, we must NOT steal it.
        let listener = match tokio::net::TcpListener::bind(&addr).await {
            Ok(l) => l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                return Err(ERR_SERVER_ADDR_IN_USE.to_string());
            }
            Err(e) => return Err(format!("{ERR_SERVER_BIND_FAILED}: {e}")),
        };

        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();

        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await;
        });

        *self.shutdown_tx.lock().await = Some(shutdown_tx);
        *self.handle.lock().await = Some(handle);

        // HTTPS-Server fuer die Mobile-Seite (Live-Kamera am Handy braucht secure context).
        // Selbst-signiertes Zertifikat fuer die aktuelle LAN-IP + localhost, bei jedem Start frisch.
        // Faellt der TLS-Setup aus, laeuft HTTP unveraendert weiter.
        // rustls 0.23 braucht einen prozessweiten Crypto-Provider, sonst panickt der TLS-Aufbau.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let https_task = {
            let ip_str = local_ip_address::local_ip()
                .map(|i| i.to_string())
                .unwrap_or_else(|_| "127.0.0.1".to_string());
            let mut sans = vec![ip_str, "localhost".to_string(), "127.0.0.1".to_string()];
            sans.dedup();
            match rcgen::generate_simple_self_signed(sans) {
                Ok(certified) => {
                    let cert_der = certified.cert.der().to_vec();
                    let key_der = certified.key_pair.serialize_der();
                    match axum_server::tls_rustls::RustlsConfig::from_der(vec![cert_der], key_der)
                        .await
                    {
                        Ok(tls_config) => {
                            let https_addr: std::net::SocketAddr =
                                ([0, 0, 0, 0], HTTPS_PORT).into();
                            Some(tokio::spawn(async move {
                                let _ = axum_server::bind_rustls(https_addr, tls_config)
                                    .serve(https_app.into_make_service())
                                    .await;
                            }))
                        }
                        Err(e) => {
                            eprintln!("[sync] HTTPS disabled (TLS config: {e})");
                            None
                        }
                    }
                }
                Err(e) => {
                    eprintln!("[sync] HTTPS disabled (cert: {e})");
                    None
                }
            }
        };
        *self.https_handle.lock().await = https_task;

        *running = true;

        // Advertise via mDNS
        if let Ok(ip) = local_ip_address::local_ip() {
            let host = ip.to_string();
            let hostname = format!("lataif-{}.local.", host.replace('.', "-"));
            if let Ok(mdns) = ServiceDaemon::new() {
                let info = ServiceInfo::new(
                    MDNS_SERVICE,
                    &format!("lataif-{}", host.replace('.', "-")),
                    &hostname,
                    &host,
                    self.port,
                    &[("version", "1")][..],
                );
                if let Ok(info) = info {
                    let _ = mdns.register(info);
                    *self.mdns.lock().await = Some(mdns);
                }
            }
        }

        Ok(format!("Server started on port {}", self.port))
    }

    pub async fn stop(&self) -> Result<String, String> {
        let mut running = self.running.lock().await;
        if !*running {
            return Ok("Server not running".into());
        }

        if let Some(mdns) = self.mdns.lock().await.take() {
            let _ = mdns.shutdown();
        }
        if let Some(tx) = self.shutdown_tx.lock().await.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.handle.lock().await.take() {
            handle.abort();
        }
        if let Some(handle) = self.https_handle.lock().await.take() {
            handle.abort();
        }

        *running = false;
        Ok("Server stopped".into())
    }

    pub async fn status(&self) -> (bool, u16, Option<String>) {
        (
            *self.running.lock().await,
            self.port,
            self.self_token.lock().await.clone(),
        )
    }
}

/// Browse the LAN for a running LATAIF sync server.
/// Returns first discovered endpoint as "http://ip:port" or None.
pub async fn discover_lan_servers(timeout_secs: u64) -> Vec<String> {
    let mut results = Vec::new();
    let mdns = match ServiceDaemon::new() {
        Ok(m) => m,
        Err(_) => return results,
    };

    let receiver = match mdns.browse(MDNS_SERVICE) {
        Ok(r) => r,
        Err(_) => return results,
    };

    let deadline = std::time::Instant::now() + Duration::from_secs(timeout_secs);

    while std::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        match tokio::time::timeout(remaining, async { receiver.recv_async().await }).await {
            Ok(Ok(event)) => {
                if let mdns_sd::ServiceEvent::ServiceResolved(info) = event {
                    for ip in info.get_addresses() {
                        let url = format!("http://{}:{}", ip, info.get_port());
                        if !results.contains(&url) {
                            results.push(url);
                        }
                    }
                }
            }
            _ => break,
        }
    }

    let _ = mdns.shutdown();
    results
}

#[cfg(test)]
mod bind_tests {
    // POST-RELEASE-SERVER — proves the OS error KIND for a second bind on an already-occupied
    // port is `AddrInUse` — the exact transient the JS autostart retries. std::net binds the same
    // OS socket tokio uses, so the ErrorKind is identical. This also demonstrates WHY we do not
    // set SO_REUSEADDR: while the first socket is alive, a second bind MUST fail (no hijack).
    use std::net::TcpListener;

    #[test]
    fn second_bind_on_occupied_port_is_addr_in_use() {
        let first = TcpListener::bind("127.0.0.1:0").expect("bind first");
        let port = first.local_addr().unwrap().port();
        let err = TcpListener::bind(("127.0.0.1", port)).expect_err("second bind must fail");
        assert_eq!(err.kind(), std::io::ErrorKind::AddrInUse);
        drop(first);
    }
}
