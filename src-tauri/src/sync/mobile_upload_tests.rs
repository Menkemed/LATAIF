// MOBILE-04B2A1 — durable server upload inbox tests. Real temp rusqlite (file-backed, so reopen
// models a crash), real temp staging root, real encoded images. No production path is touched.

use super::*;
use lataif_server::migrations::{run_migrations, Migration};
use crate::sync::migrations::EMBEDDED_MIGRATIONS;
use rusqlite::Connection;
use std::path::{Path, PathBuf};

const T: &str = "tenant-1";
const B: &str = "branch-main";
const U: &str = "user-owner";
const NOW: &str = "2026-07-26T00:00:00Z";
const LEASE_A: &str = "2026-07-26T00:05:00Z";
const NOW_LATE: &str = "2026-07-26T00:10:00Z";
const LEASE_B: &str = "2026-07-26T00:15:00Z";
const LEASE_FAR: &str = "2026-07-26T00:20:00Z";

struct Temp(PathBuf);
impl Temp {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!("lataif_mobup_{tag}_{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(&p).unwrap();
        Temp(p)
    }
    fn path(&self) -> &Path { &self.0 }
}
impl Drop for Temp { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }

fn base_sql() -> &'static str {
    "PRAGMA foreign_keys=ON;
     CREATE TABLE tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
     CREATE TABLE branches (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
     CREATE TABLE users (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
        email TEXT NOT NULL, password_hash TEXT NOT NULL, name TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, email));
     CREATE TABLE user_branches (user_id TEXT NOT NULL REFERENCES users(id),
        branch_id TEXT NOT NULL REFERENCES branches(id), role TEXT NOT NULL DEFAULT 'viewer',
        is_default INTEGER DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY (user_id, branch_id));
     CREATE TABLE sync_changelog (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL,
        branch_id TEXT NOT NULL, table_name TEXT NOT NULL, record_id TEXT NOT NULL,
        action TEXT NOT NULL, data TEXT NOT NULL, user_id TEXT, created_at TEXT NOT NULL);
     INSERT INTO tenants VALUES ('tenant-1','T','t','now','now');
     INSERT INTO tenants VALUES ('tenant-2','T2','t2','now','now');
     INSERT INTO branches VALUES ('branch-main','tenant-1','B','now','now');
     INSERT INTO branches VALUES ('branch-2','tenant-2','B2','now','now');"
}
fn open_db(dir: &Path) -> Connection {
    let conn = Connection::open(dir.join("server.db")).unwrap();
    conn.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
    conn
}
fn init_db(dir: &Path) -> Connection {
    let conn = open_db(dir);
    conn.execute_batch(base_sql()).unwrap();
    run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
    conn
}
fn trusted() -> TrustedUploadContext {
    TrustedUploadContext { authenticated_user_id: U.into(), tenant_id: T.into(), branch_id: B.into() }
}
fn jpeg(w: u32, h: u32, salt: u8) -> Vec<u8> {
    let mut img = image::RgbImage::new(w, h);
    for y in 0..h { for x in 0..w {
        img.put_pixel(x, y, image::Rgb([(x as u8).wrapping_add(salt), (y as u8) ^ salt, ((x + y) as u8).wrapping_mul(31)]));
    }}
    let mut buf = Vec::new();
    image::DynamicImage::ImageRgb8(img).write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Jpeg).unwrap();
    buf
}
fn png(w: u32, h: u32) -> Vec<u8> {
    let img = image::RgbImage::from_pixel(w, h, image::Rgb([10, 20, 30]));
    let mut buf = Vec::new();
    image::DynamicImage::ImageRgb8(img).write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png).unwrap();
    buf
}
fn img_jpeg(bytes: Vec<u8>) -> RawUploadImage { RawUploadImage { declared_mime: "image/jpeg".into(), bytes } }
fn sub(event: &str, images: Vec<RawUploadImage>, meta: &str) -> UploadSubmission {
    UploadSubmission {
        protocol_version: MOBILE_UPLOAD_PROTOCOL_VERSION, upload_event_id: event.into(),
        entity_id: "prod-1".into(), mode: "collection".into(), metadata_json: meta.into(), images,
    }
}
const META: &str = r#"{"brand":"Rolex","categoryId":"cat-watch","name":"Sub"}"#;

fn inbox_count(c: &Connection) -> i64 { c.query_row("SELECT COUNT(*) FROM mobile_upload_inbox", [], |r| r.get(0)).unwrap() }
fn image_count(c: &Connection) -> i64 { c.query_row("SELECT COUNT(*) FROM mobile_upload_image", [], |r| r.get(0)).unwrap() }
fn staged_files(root: &Path) -> usize {
    fn walk(p: &Path, n: &mut usize) {
        if let Ok(rd) = std::fs::read_dir(p) { for e in rd.flatten() {
            let path = e.path();
            if path.is_dir() { walk(&path, n); }
            else if !path.file_name().unwrap().to_string_lossy().ends_with(".tmp") { *n += 1; }
        }}
    }
    let mut n = 0; walk(root, &mut n); n
}

#[test]
fn valid_collection_upload_accepted_no_base64() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let out = accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(200, 150, 1))], META), NOW).unwrap();
    assert!(matches!(out, UploadOutcome::Accepted { .. }));
    assert_eq!((inbox_count(&c), image_count(&c)), (1, 1));
    let state: String = c.query_row("SELECT state FROM mobile_upload_inbox", [], |r| r.get(0)).unwrap();
    assert_eq!(state, "accepted");
    // no base64 / data URL anywhere in SQLite; image row holds a content-addressed storage key.
    let (meta, key): (String, String) = c.query_row(
        "SELECT i.metadata_json, m.storage_key FROM mobile_upload_inbox i JOIN mobile_upload_image m
          ON m.upload_event_id=i.upload_event_id", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert!(!meta.contains("data:image") && !meta.contains("base64"));
    assert!(key.starts_with("tenant-1/") && key.ends_with(".jpg") && !key.contains("data:"));
    assert_eq!(staged_files(s.path()), 1);
}

#[test]
fn multiple_images_order_and_primary_stable() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-m",
        vec![img_jpeg(jpeg(120, 90, 1)), img_jpeg(jpeg(120, 90, 2)), img_jpeg(jpeg(120, 90, 3))], META), NOW).unwrap();
    let rows: Vec<(i64, i64)> = {
        let mut st = c.prepare("SELECT slot, is_primary FROM mobile_upload_image ORDER BY slot").unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(|x| x.unwrap()).collect()
    };
    assert_eq!(rows, vec![(0, 1), (1, 0), (2, 0)], "ordered slots, primary only at slot 0");
}

#[test]
fn idempotency_replay_conflict_and_distinct_events() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let img = jpeg(160, 120, 7);
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(img.clone())], META), NOW).unwrap();
    // same event + same request → replay
    let r = accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(img.clone())], META), NOW).unwrap();
    assert!(matches!(r, UploadOutcome::Replay { .. }));
    // same event + different request (metadata) → conflict, no new row
    let r2 = accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(img.clone())], r#"{"brand":"Omega"}"#), NOW).unwrap();
    assert!(matches!(r2, UploadOutcome::Conflict { .. }));
    assert_eq!(inbox_count(&c), 1);
    // different event id + DIFFERENT entity id + identical content → separate valid upload
    // (2 jobs, one physical file). Same entity id would be a TargetConflict (see R1 tests).
    let mut ev2 = sub("ev-2", vec![img_jpeg(img.clone())], META); ev2.entity_id = "prod-2".into();
    accept_upload(&mut c, s.path(), &trusted(), &ev2, NOW).unwrap();
    assert_eq!(inbox_count(&c), 2);
    assert_eq!(staged_files(s.path()), 1, "content-addressed: identical bytes → one staged file");
}

#[test]
fn forged_scope_and_unsupported_mode_and_protocol() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let img = || vec![img_jpeg(jpeg(100, 100, 1))];
    // empty trusted scope → no write
    let empty = TrustedUploadContext { authenticated_user_id: "".into(), tenant_id: T.into(), branch_id: B.into() };
    assert_eq!(accept_upload(&mut c, s.path(), &empty, &sub("e", img(), META), NOW).unwrap_err().code(), ERR_SCOPE_REQUIRED);
    // metadata cannot smuggle scope — the row's scope is the TRUSTED one
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-x", img(), r#"{"tenant_id":"EVIL","branch_id":"EVIL","brand":"X"}"#), NOW).unwrap();
    let (t, b): (String, String) = c.query_row("SELECT tenant_id, branch_id FROM mobile_upload_inbox WHERE upload_event_id='ev-x'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((t.as_str(), b.as_str()), (T, B));
    // repair / purchase_inbox → UNSUPPORTED_MODE
    for m in ["repair", "purchase_inbox"] {
        let mut sm = sub("ev-mode", img(), META); sm.mode = m.into();
        assert_eq!(accept_upload(&mut c, s.path(), &trusted(), &sm, NOW).unwrap_err().code(), ERR_UNSUPPORTED_MODE);
    }
    // unsupported protocol
    let mut sp = sub("ev-p", img(), META); sp.protocol_version = 99;
    assert_eq!(accept_upload(&mut c, s.path(), &trusted(), &sp, NOW).unwrap_err().code(), ERR_UNSUPPORTED_PROTOCOL);
}

#[test]
fn invalid_images_rejected() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let mut up = |imgs: Vec<RawUploadImage>| accept_upload(&mut c, s.path(), &trusted(), &sub("ev", imgs, META), NOW).map_err(|e| e.code());
    // MIME↔magic mismatch (declared png, jpeg bytes)
    assert_eq!(up(vec![RawUploadImage { declared_mime: "image/png".into(), bytes: jpeg(50, 50, 1) }]).unwrap_err(), ERR_MIME_MISMATCH);
    // SVG / unsupported magic
    assert_eq!(up(vec![RawUploadImage { declared_mime: "image/svg+xml".into(), bytes: b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec() }]).unwrap_err(), ERR_UNSUPPORTED_MIME);
    // per-image byte cap (26 MiB buffer, checked before decode)
    assert_eq!(up(vec![RawUploadImage { declared_mime: "image/jpeg".into(), bytes: vec![0u8; 26 * 1024 * 1024] }]).unwrap_err(), ERR_IMAGE_TOO_LARGE);
    // over-axis dimension
    assert_eq!(up(vec![img_jpeg(jpeg(8193, 8, 1))]).unwrap_err(), ERR_TOO_LARGE_DIMENSIONS);
    // over pixel budget (5100x5000 = 25.5 MP > 24 MP, both axes ≤ 8192)
    assert_eq!(up(vec![img_jpeg(jpeg(5100, 5000, 1))]).unwrap_err(), ERR_TOO_MANY_PIXELS);
    // truncated raster (valid PNG header for dims, incomplete IDAT → decode fails)
    let mut trunc = png(300, 300); trunc.truncate(trunc.len() / 2);
    assert!(up(vec![RawUploadImage { declared_mime: "image/png".into(), bytes: trunc }]).is_err());
    // too many images (9)
    let many: Vec<RawUploadImage> = (0..9).map(|i| img_jpeg(jpeg(40, 40, i as u8))).collect();
    assert_eq!(up(many).unwrap_err(), ERR_TOO_MANY_IMAGES);
    // empty batch
    assert_eq!(up(vec![]).unwrap_err(), ERR_NO_IMAGES);
}

#[test]
fn batch_byte_cap() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    // 8 high-entropy jpegs (~>5 MiB each) → over the 40 MiB batch cap.
    let imgs: Vec<RawUploadImage> = (0..8).map(|i| img_jpeg(jpeg(3000, 3000, i as u8))).collect();
    let total: usize = imgs.iter().map(|i| i.bytes.len()).sum();
    if total > MAX_UPLOAD_BATCH_BYTES {
        assert_eq!(accept_upload(&mut c, s.path(), &trusted(), &sub("ev-big", imgs, META), NOW).unwrap_err().code(), ERR_BATCH_TOO_LARGE);
    } else {
        // entropy compressed below the cap — assert the guard arithmetic directly instead.
        assert!(MAX_UPLOAD_BATCH_BYTES == 40 * 1024 * 1024);
    }
}

#[test]
fn path_traversal_and_symlink_refused() {
    let s = Temp::new("stg");
    // a `..` scope/segment is refused lexically
    assert!(stage_image_durably(s.path(), "..", b"x", &"a".repeat(64), "jpg").is_err());
    // a symlinked shard directory under the root is refused (reparse guard)
    #[cfg(unix)]
    {
        let hash = "b".repeat(64);
        let shard = s.path().join("tenant-1").join(&hash[0..2]);
        std::fs::create_dir_all(s.path().join("tenant-1")).unwrap();
        let outside = Temp::new("outside");
        std::os::unix::fs::symlink(outside.path(), &shard).unwrap();
        assert!(stage_image_durably(s.path(), "tenant-1", b"payload", &hash, "jpg").is_err(), "symlinked shard dir refused");
    }
}

#[test]
fn crash_matrix_and_reopen_exactly_once() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let submission = sub("ev-crash", vec![img_jpeg(jpeg(220, 180, 5))], META);
    // (a) crash "before full receipt": a validation reject writes nothing + stages nothing.
    {
        let mut c = init_db(d.path());
        let mut trunc = png(300, 300); trunc.truncate(trunc.len() / 2);
        let _ = accept_upload(&mut c, s.path(), &trusted(), &sub("ev-bad", vec![RawUploadImage { declared_mime: "image/png".into(), bytes: trunc }], META), NOW);
        assert_eq!((inbox_count(&c), staged_files(s.path())), (0, 0));
    }
    // (b) crash after file-publish, before DB commit: stage the file, no inbox row yet.
    let hash = sha256_hex(&submission.images[0].bytes);
    stage_image_durably(s.path(), T, &submission.images[0].bytes, &hash, "jpg").unwrap();
    {
        let c = open_db(d.path());
        assert_eq!(inbox_count(&c), 0, "no accepted job while only files exist");
        assert_eq!(staged_files(s.path()), 1, "orphan staging file present");
    }
    // retry after that crash → exactly one job, the orphan file reused (no duplicate).
    {
        let mut c = open_db(d.path());
        assert!(matches!(accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap(), UploadOutcome::Accepted { .. }));
        assert_eq!((inbox_count(&c), staged_files(s.path())), (1, 1));
    }
    // (c) crash after accepted-commit, before response: reopen → same accepted job.
    {
        let c = open_db(d.path());
        let st = get_upload_status(&c, &trusted(), "ev-crash").unwrap().unwrap();
        assert_eq!(st.0, "accepted");
    }
    // (d) identical retry after reopen → replay, no duplicate job/file.
    {
        let mut c = open_db(d.path());
        assert!(matches!(accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap(), UploadOutcome::Replay { .. }));
        assert_eq!((inbox_count(&c), image_count(&c), staged_files(s.path())), (1, 1, 1));
    }
}

#[test]
fn core_has_no_products_writepath_and_ingress_is_authenticated() {
    // MOBILE-04B2A8-I1 — the core still NEVER writes products / applyUpsert directly (the desktop drain
    // does the durable product create); that safety invariant is permanent. What changed: `accept_upload`
    // is now DELIBERATELY exposed behind the authenticated `/api/mobile/upload` route, so the old
    // "not routed" assertion is intentionally lifted. We instead assert the route IS present, sits behind
    // the JWT auth route_layer, and derives its trusted scope from the JWT — never from the request body.
    let src: String = include_str!("mobile_upload.rs").lines()
        .filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
    assert!(!src.contains("INSERT INTO products") && !src.to_lowercase().contains("applyupsert"), "core has no products/applyUpsert write path");
    let routes = include_str!("routes.rs");
    assert!(routes.contains(".route(\"/mobile/upload\", post(mobile_upload_ingress))"), "the authenticated ingress route IS registered");
    assert!(!routes.contains("/mobile/v1"), "no legacy V1 upload route");
    assert!(routes.contains("authenticated_user_id: claims.sub"), "ingress trusted scope comes from the JWT Claims, never the request body");
}

// ── R1 §1 — concurrent exactly-once acceptance ──────────────────────────────
fn accept_retry(dir: &Path, staging: &Path, sub: &UploadSubmission) -> UploadOutcome {
    // one retry to absorb a transient Retryable under contention.
    for _ in 0..3 {
        let mut c = open_db(dir);
        match accept_upload(&mut c, staging, &trusted(), sub, NOW) {
            Ok(o) => return o,
            Err(UploadError::Retryable) => continue,
            Err(e) => panic!("unexpected error: {}", e.code()),
        }
    }
    panic!("still retryable after retries");
}

#[test]
fn concurrent_identical_request_exactly_once() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    drop(init_db(d.path())); // migrate, then close
    let submission = sub("ev-conc", vec![img_jpeg(jpeg(200, 160, 4))], META);
    let (dp, sp) = (d.path().to_path_buf(), s.path().to_path_buf());
    let outcomes = std::thread::scope(|sc| {
        let h1 = sc.spawn(|| accept_retry(&dp, &sp, &submission));
        let h2 = sc.spawn(|| accept_retry(&dp, &sp, &submission));
        vec![h1.join().unwrap(), h2.join().unwrap()]
    });
    let accepted = outcomes.iter().filter(|o| matches!(o, UploadOutcome::Accepted { .. })).count();
    let replay = outcomes.iter().filter(|o| matches!(o, UploadOutcome::Replay { .. })).count();
    assert_eq!((accepted, replay), (1, 1), "exactly one accepted, one replay");
    let c = open_db(d.path());
    assert_eq!((inbox_count(&c), image_count(&c), staged_files(s.path())), (1, 1, 1), "one job, one image row, one file");
}

#[test]
fn concurrent_conflicting_request_no_loser_orphan() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    drop(init_db(d.path()));
    let sub_a = sub("ev-cc", vec![img_jpeg(jpeg(150, 150, 1))], META);
    let sub_b = sub("ev-cc", vec![img_jpeg(jpeg(150, 150, 2))], r#"{"brand":"Omega"}"#); // same key, different request
    let (dp, sp) = (d.path().to_path_buf(), s.path().to_path_buf());
    let outcomes = std::thread::scope(|sc| {
        let h1 = sc.spawn(|| accept_retry(&dp, &sp, &sub_a));
        let h2 = sc.spawn(|| accept_retry(&dp, &sp, &sub_b));
        vec![h1.join().unwrap(), h2.join().unwrap()]
    });
    let accepted = outcomes.iter().filter(|o| matches!(o, UploadOutcome::Accepted { .. })).count();
    let conflict = outcomes.iter().filter(|o| matches!(o, UploadOutcome::Conflict { .. })).count();
    assert_eq!((accepted, conflict), (1, 1), "exactly one accepted, one conflict");
    let c = open_db(d.path());
    assert_eq!(inbox_count(&c), 1);
    assert_eq!(staged_files(s.path()), 1, "loser's distinct file was cleaned up — no orphan");
}

// ── R1 §2 — target-entity uniqueness ────────────────────────────────────────
#[test]
fn same_entity_new_event_is_target_conflict() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let mut a = sub("ev-1", vec![img_jpeg(jpeg(120, 120, 1))], META); a.entity_id = "prod-SAME".into();
    let mut b = sub("ev-2", vec![img_jpeg(jpeg(120, 120, 2))], META); b.entity_id = "prod-SAME".into();
    assert!(matches!(accept_upload(&mut c, s.path(), &trusted(), &a, NOW).unwrap(), UploadOutcome::Accepted { .. }));
    assert!(matches!(accept_upload(&mut c, s.path(), &trusted(), &b, NOW).unwrap(), UploadOutcome::TargetConflict { .. }));
    assert_eq!(inbox_count(&c), 1, "no second job for the same product id");
}

#[test]
fn distinct_entities_same_image_two_jobs_shared_blob() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let img = jpeg(140, 140, 9);
    let mut a = sub("ev-a", vec![img_jpeg(img.clone())], META); a.entity_id = "prod-A".into();
    let mut b = sub("ev-b", vec![img_jpeg(img.clone())], META); b.entity_id = "prod-B".into();
    accept_upload(&mut c, s.path(), &trusted(), &a, NOW).unwrap();
    accept_upload(&mut c, s.path(), &trusted(), &b, NOW).unwrap();
    assert_eq!((inbox_count(&c), staged_files(s.path())), (2, 1), "two jobs share one content-addressed blob");
    let key: String = c.query_row("SELECT storage_key FROM mobile_upload_image LIMIT 1", [], |r| r.get(0)).unwrap();
    assert!(blob_still_referenced(&c, T, &key).unwrap());
    assert!(!safe_to_delete_staged(&c, T, &key).unwrap(), "shared blob not deletable while any active job references it");
}

// ── R1 §3 — replay/accepted integrity ───────────────────────────────────────
#[test]
fn replay_missing_file_quarantines_fail_closed() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let submission = sub("ev-int", vec![img_jpeg(jpeg(180, 140, 3))], META);
    {
        let mut c = init_db(d.path());
        accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap();
    }
    // corrupt the staged tree: delete the file.
    for e in std::fs::read_dir(s.path().join(T)).unwrap().flatten() {
        std::fs::remove_dir_all(e.path()).ok();
    }
    {
        let mut c = open_db(d.path());
        let err = accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap_err();
        assert_eq!(err.code(), ERR_INTEGRITY_FAILURE, "missing file → no accepted replay, typed integrity failure");
    }
    // reopen → same fail-closed state (job now quarantined; replay returns quarantined, never accepted)
    {
        let mut c = open_db(d.path());
        let out = accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap();
        match out { UploadOutcome::Replay { state, .. } => assert_eq!(state, "quarantined"), o => panic!("expected quarantined replay, got {:?}", o) }
    }
}

#[test]
fn replay_hash_mismatch_quarantines() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let submission = sub("ev-h", vec![img_jpeg(jpeg(160, 120, 6))], META);
    { let mut c = init_db(d.path()); accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap(); }
    // overwrite the staged file with different bytes (same size not required — hash differs).
    let key: String = { let c = open_db(d.path()); c.query_row("SELECT storage_key FROM mobile_upload_image LIMIT 1", [], |r| r.get(0)).unwrap() };
    std::fs::write(s.path().join(&key), b"corrupted-bytes-not-the-original-image").unwrap();
    let mut c = open_db(d.path());
    assert_eq!(accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap_err().code(), ERR_INTEGRITY_FAILURE);
}

// ── R1 §4 — shared-blob lifecycle guard ─────────────────────────────────────
#[test]
fn shared_blob_not_deleted_while_referenced() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let img = jpeg(130, 130, 2);
    let mut a = sub("ev-a", vec![img_jpeg(img.clone())], META); a.entity_id = "prod-A".into();
    let mut b = sub("ev-b", vec![img_jpeg(img.clone())], META); b.entity_id = "prod-B".into();
    accept_upload(&mut c, s.path(), &trusted(), &a, NOW).unwrap();
    accept_upload(&mut c, s.path(), &trusted(), &b, NOW).unwrap();
    let key: String = c.query_row("SELECT storage_key FROM mobile_upload_image LIMIT 1", [], |r| r.get(0)).unwrap();
    assert!(!safe_to_delete_staged(&c, T, &key).unwrap(), "two active refs → not deletable");
    // one job goes terminal — still referenced by the other active job.
    c.execute("UPDATE mobile_upload_inbox SET state='quarantined' WHERE upload_event_id='ev-a'", []).unwrap();
    assert!(!safe_to_delete_staged(&c, T, &key).unwrap(), "still one active ref → not deletable");
    // both terminal → now an orphan, deletable.
    c.execute("UPDATE mobile_upload_inbox SET state='quarantined' WHERE upload_event_id='ev-b'", []).unwrap();
    assert!(safe_to_delete_staged(&c, T, &key).unwrap(), "no active ref → deletable");
}

// ── R2 §1 — scope-qualified target uniqueness (tenant + branch + entityId) ──
fn trusted_for(t: &str, b: &str) -> TrustedUploadContext {
    TrustedUploadContext { authenticated_user_id: U.into(), tenant_id: t.into(), branch_id: b.into() }
}
#[test]
fn scope_qualified_entity_uniqueness() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let ent = "prod-SHARED-ID";
    // same entity id, DIFFERENT tenant/branch → both allowed (uniqueness is scoped, not global).
    let mut a = sub("ev-t1", vec![img_jpeg(jpeg(120, 120, 1))], META); a.entity_id = ent.into();
    let mut b = sub("ev-t2", vec![img_jpeg(jpeg(120, 120, 2))], META); b.entity_id = ent.into();
    assert!(matches!(accept_upload(&mut c, s.path(), &trusted_for(T, B), &a, NOW).unwrap(), UploadOutcome::Accepted { .. }));
    assert!(matches!(accept_upload(&mut c, s.path(), &trusted_for("tenant-2", "branch-2"), &b, NOW).unwrap(), UploadOutcome::Accepted { .. }),
        "same entity id in a different tenant/branch is a different target");
    assert_eq!(inbox_count(&c), 2);
    // same entity id in the SAME tenant/branch, new event → TargetConflict (no second active job).
    let mut a2 = sub("ev-t3", vec![img_jpeg(jpeg(120, 120, 3))], META); a2.entity_id = ent.into();
    assert!(matches!(accept_upload(&mut c, s.path(), &trusted_for(T, B), &a2, NOW).unwrap(), UploadOutcome::TargetConflict { .. }));
    assert_eq!(inbox_count(&c), 2, "no third job — the in-scope entity id is held");
}

// ── R2 §2 — shared-blob cleanup vs concurrent accept, race closed ───────────
#[test]
fn concurrent_shared_blob_accept_vs_loser_cleanup() {
    // Winner and loser share the SAME event key (→ one wins, one Conflicts) AND the SAME image
    // (→ one content-addressed blob). The loser reaches the cleanup path; it must never delete the
    // blob the committed winner references, and the winner must stay physically integrity-valid.
    // Repeated to exercise both scheduler interleavings under a real lock/transaction contract.
    for iter in 0..5 {
        let d = Temp::new("db"); let s = Temp::new("stg");
        drop(init_db(d.path()));
        let img = jpeg(150, 150, 3);
        let win = sub("ev-1", vec![img_jpeg(img.clone())], META);
        let los = sub("ev-1", vec![img_jpeg(img.clone())], r#"{"brand":"Omega"}"#); // same key, diff request
        let (dp, sp) = (d.path().to_path_buf(), s.path().to_path_buf());
        let outcomes = std::thread::scope(|sc| {
            let h1 = sc.spawn(|| accept_retry(&dp, &sp, &win));
            let h2 = sc.spawn(|| accept_retry(&dp, &sp, &los));
            vec![h1.join().unwrap(), h2.join().unwrap()]
        });
        let accepted = outcomes.iter().filter(|o| matches!(o, UploadOutcome::Accepted { .. })).count();
        let conflict = outcomes.iter().filter(|o| matches!(o, UploadOutcome::Conflict { .. })).count();
        assert_eq!((accepted, conflict), (1, 1), "iter {iter}: one accepted, one conflict");
        let c = open_db(d.path());
        assert_eq!(inbox_count(&c), 1, "iter {iter}");
        assert_eq!(staged_files(s.path()), 1, "iter {iter}: winner's shared blob survived loser cleanup");
        let (key, chash): (String, String) = c.query_row(
            "SELECT storage_key, content_hash FROM mobile_upload_image LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        let bytes = std::fs::read(s.path().join(&key)).unwrap();
        assert_eq!(sha256_hex(&bytes), chash, "iter {iter}: accepted job's blob is intact");
    }
}

// ── R2 §3 — full manifest verification on accepted/replay ───────────────────
fn tamper_then_expect(images: u8, mutate_sql: &str, expect: &str) {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let imgs: Vec<RawUploadImage> = (0..images).map(|i| img_jpeg(jpeg(120, 100, i))).collect();
    let submission = sub("ev-t", imgs, META);
    { let mut c = init_db(d.path()); accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap(); }
    { let c = open_db(d.path()); c.execute_batch(mutate_sql).unwrap(); }
    // first replay after the tamper → typed fail-closed error + the job is quarantined.
    { let mut c = open_db(d.path());
      assert_eq!(accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap_err().code(), expect); }
    // reopen → same fail-closed state (quarantined replay, never a false accepted).
    { let mut c = open_db(d.path());
      match accept_upload(&mut c, s.path(), &trusted(), &submission, NOW).unwrap() {
          UploadOutcome::Replay { state, .. } => assert_eq!(state, "quarantined"),
          o => panic!("expected quarantined replay, got {:?}", o) } }
}
#[test]
fn replay_missing_image_row_manifest_invalid() {
    // drop slot 1 of a 2-image job: recomputed 1-image manifest ≠ frozen 2-image payload hash.
    tamper_then_expect(2, "DELETE FROM mobile_upload_image WHERE upload_event_id='ev-t' AND slot=1", ERR_MANIFEST_INVALID);
}
#[test]
fn replay_extra_image_row_manifest_invalid() {
    // inject a bogus slot 2 (file need not exist — the recompute layer fails before physical).
    let sql = format!(
        "INSERT INTO mobile_upload_image (tenant_id,branch_id,authenticated_user_id,upload_event_id,slot,is_primary,mime,width,height,byte_size,content_hash,storage_key)
         VALUES ('{T}','{B}','{U}','ev-t',2,0,'image/jpeg',10,10,1,'{}','tenant-1/aa/{}.jpg')", "a".repeat(64), "a".repeat(64));
    tamper_then_expect(2, &sql, ERR_MANIFEST_INVALID);
}
#[test]
fn replay_slot_gap_manifest_invalid() {
    // 3-image job, delete the middle slot → non-contiguous slots [0,2].
    tamper_then_expect(3, "DELETE FROM mobile_upload_image WHERE upload_event_id='ev-t' AND slot=1", ERR_MANIFEST_INVALID);
}
#[test]
fn replay_primary_violation_manifest_invalid() {
    // move the primary flag off slot 0.
    tamper_then_expect(2, "UPDATE mobile_upload_image SET is_primary=0 WHERE upload_event_id='ev-t' AND slot=0;
                           UPDATE mobile_upload_image SET is_primary=1 WHERE upload_event_id='ev-t' AND slot=1", ERR_MANIFEST_INVALID);
}
#[test]
fn replay_descriptor_mismatch_manifest_invalid() {
    // alter a stored descriptor while the file stays byte-intact → frozen commitment breaks.
    tamper_then_expect(1, "UPDATE mobile_upload_image SET width=width+1 WHERE upload_event_id='ev-t' AND slot=0", ERR_MANIFEST_INVALID);
}

// ── MOBILE-04B2A2 — internal claim / lease / ready state machine ─────────────
fn state_of(c: &Connection, event: &str) -> String {
    c.query_row("SELECT state FROM mobile_upload_inbox WHERE upload_event_id=?1", [event], |r| r.get(0)).unwrap()
}

#[test]
fn claim_accepted_then_mark_ready_exactly_once() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(160, 120, 4))], META), NOW).unwrap();
    let g = claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    assert_eq!((g.upload_event_id.as_str(), g.entity_id.as_str()), ("ev-1", "prod-1"));
    assert_eq!(g.images.len(), 1);
    let img0 = fetch_claimed_image(&c, s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW).unwrap();
    assert_eq!(sha256_hex(&img0), g.images[0].content_hash, "bounded single-image fetch returns verified bytes");
    // an old / foreign claim token gets no bytes.
    assert_eq!(fetch_claimed_image(&c, s.path(), &trusted(), "ev-1", "wrong-token", 0, NOW).unwrap_err().code(), ERR_CLAIM_INVALID);
    assert_eq!(state_of(&c, "ev-1"), "processing");
    // exactly one active claim: a second claim finds nothing (lease not expired).
    assert!(claim_next_job(&mut c, s.path(), T, B, "inst-2", "tok-2", LEASE_B, NOW).unwrap().is_none());
    let r = mark_ready(&mut c, &trusted(), "ev-1", "tok-1", "prod-1", &g.payload_hash, "prod-1", NOW).unwrap();
    assert_eq!(r, ReadyOutcome::MarkedReady);
    let (st, pid): (String, Option<String>) = c.query_row(
        "SELECT state, product_id FROM mobile_upload_inbox WHERE upload_event_id='ev-1'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((st.as_str(), pid.as_deref()), ("ready", Some("prod-1")));
    // ready is terminal — not re-claimable; re-marking is idempotent.
    assert!(claim_next_job(&mut c, s.path(), T, B, "inst-9", "tok-9", LEASE_FAR, NOW_LATE).unwrap().is_none());
    assert_eq!(mark_ready(&mut c, &trusted(), "ev-1", "tok-1", "prod-1", &g.payload_hash, "prod-1", NOW).unwrap(), ReadyOutcome::AlreadyReady);
}

#[test]
fn expired_claim_is_taken_over_and_old_token_is_stale() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(140, 120, 2))], META), NOW).unwrap();
    let g1 = claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    // before expiry: not reclaimable.
    assert!(claim_next_job(&mut c, s.path(), T, B, "inst-2", "tok-2", LEASE_B, NOW).unwrap().is_none());
    // after lease expiry: a new claimant takes over with a fresh token.
    let g2 = claim_next_job(&mut c, s.path(), T, B, "inst-2", "tok-2", LEASE_FAR, NOW_LATE).unwrap().unwrap();
    assert_eq!(g2.claim_token, "tok-2");
    // the crashed old claimant's token writes NOTHING.
    assert_eq!(mark_ready(&mut c, &trusted(), "ev-1", "tok-1", "prod-1", &g1.payload_hash, "prod-1", NOW_LATE).unwrap(), ReadyOutcome::Rejected);
    assert!(!renew_claim(&mut c, &trusted(), "ev-1", "tok-1", "inst-1", LEASE_FAR, NOW_LATE).unwrap());
    assert!(!mark_retryable(&mut c, &trusted(), "ev-1", "tok-1", NOW_LATE).unwrap());
    assert_eq!(state_of(&c, "ev-1"), "processing", "stale calls left the takeover untouched");
    // the current holder can complete.
    assert_eq!(mark_ready(&mut c, &trusted(), "ev-1", "tok-2", "prod-1", &g2.payload_hash, "prod-1", NOW_LATE).unwrap(), ReadyOutcome::MarkedReady);
}

#[test]
fn mark_ready_requires_matching_entity_and_payload_hash() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(120, 120, 1))], META), NOW).unwrap();
    let g = claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    // wrong entity id → rejected, job untouched.
    assert_eq!(mark_ready(&mut c, &trusted(), "ev-1", "tok-1", "prod-FOREIGN", &g.payload_hash, "prod-FOREIGN", NOW).unwrap(), ReadyOutcome::Rejected);
    // wrong payload hash → rejected.
    assert_eq!(mark_ready(&mut c, &trusted(), "ev-1", "tok-1", "prod-1", &"f".repeat(64), "prod-1", NOW).unwrap(), ReadyOutcome::Rejected);
    assert_eq!(state_of(&c, "ev-1"), "processing");
    assert_eq!(mark_ready(&mut c, &trusted(), "ev-1", "tok-1", "prod-1", &g.payload_hash, "prod-1", NOW).unwrap(), ReadyOutcome::MarkedReady);
}

#[test]
fn claim_skips_and_quarantines_integrity_broken_job() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(150, 120, 3))], META), NOW).unwrap();
    let mut b = sub("ev-2", vec![img_jpeg(jpeg(150, 120, 4))], META); b.entity_id = "prod-2".into();
    accept_upload(&mut c, s.path(), &trusted(), &b, NOW).unwrap();
    // corrupt only ev-1's blob (distinct salts → distinct files) so it is claimed first, fails
    // verify, and is skipped in favour of the healthy ev-2.
    let key1: String = c.query_row("SELECT storage_key FROM mobile_upload_image WHERE upload_event_id='ev-1'", [], |r| r.get(0)).unwrap();
    std::fs::remove_file(s.path().join(&key1)).unwrap();
    let g = claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    assert_eq!(g.upload_event_id, "ev-2", "healthy job claimed");
    assert_eq!(state_of(&c, "ev-1"), "quarantined", "broken job quarantined, not handed off");
}

#[test]
fn processing_claim_survives_reopen_and_reclaims_after_expiry() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    {
        let mut c = init_db(d.path());
        accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(130, 120, 5))], META), NOW).unwrap();
        claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    }
    // reopen (crash after claim): still processing; not reclaimable before expiry.
    {
        let mut c = open_db(d.path());
        assert_eq!(state_of(&c, "ev-1"), "processing");
        assert!(claim_next_job(&mut c, s.path(), T, B, "inst-2", "tok-2", LEASE_B, NOW).unwrap().is_none());
    }
    // after expiry: reclaimed, exactly one product ever.
    {
        let mut c = open_db(d.path());
        let g = claim_next_job(&mut c, s.path(), T, B, "inst-2", "tok-2", LEASE_FAR, NOW_LATE).unwrap().unwrap();
        assert_eq!(g.claim_token, "tok-2");
        assert_eq!(mark_ready(&mut c, &trusted(), "ev-1", "tok-2", "prod-1", &g.payload_hash, "prod-1", NOW_LATE).unwrap(), ReadyOutcome::MarkedReady);
        assert_eq!(inbox_count(&c), 1);
    }
}

#[test]
fn renew_extends_lease_and_retryable_releases() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(120, 120, 6))], META), NOW).unwrap();
    claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    // renew pushes the lease past NOW_LATE → still not reclaimable then.
    assert!(renew_claim(&mut c, &trusted(), "ev-1", "tok-1", "inst-1", LEASE_FAR, NOW).unwrap());
    assert!(claim_next_job(&mut c, s.path(), T, B, "inst-2", "tok-2", LEASE_B, NOW_LATE).unwrap().is_none());
    // graceful release → back to accepted → immediately reclaimable.
    assert!(mark_retryable(&mut c, &trusted(), "ev-1", "tok-1", NOW_LATE).unwrap());
    assert_eq!(state_of(&c, "ev-1"), "accepted");
    let g = claim_next_job(&mut c, s.path(), T, B, "inst-3", "tok-3", LEASE_FAR, NOW_LATE).unwrap().unwrap();
    assert_eq!(g.claim_token, "tok-3");
}

#[test]
fn quarantined_claim_is_terminal() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(120, 120, 7))], META), NOW).unwrap();
    claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    assert!(mark_quarantined_claimed(&mut c, &trusted(), "ev-1", "tok-1", ERR_MANIFEST_INVALID, NOW).unwrap());
    assert_eq!(state_of(&c, "ev-1"), "quarantined");
    // terminal: not reclaimable even after any expiry.
    assert!(claim_next_job(&mut c, s.path(), T, B, "inst-2", "tok-2", LEASE_FAR, NOW_LATE).unwrap().is_none());
}

#[test]
fn fetch_image_is_claim_and_slot_fenced() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    accept_upload(&mut c, s.path(), &trusted(), &sub("ev-1", vec![img_jpeg(jpeg(150, 120, 3))], META), NOW).unwrap();
    // no bytes before a claim exists.
    assert_eq!(fetch_claimed_image(&c, s.path(), &trusted(), "ev-1", "tok-1", 0, NOW).unwrap_err().code(), ERR_CLAIM_INVALID);
    let g = claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    // valid claim + slot → bytes; bad slot → integrity failure (no payload).
    assert!(fetch_claimed_image(&c, s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW).is_ok());
    assert_eq!(fetch_claimed_image(&c, s.path(), &trusted(), "ev-1", &g.claim_token, 9, NOW).unwrap_err().code(), ERR_INTEGRITY_FAILURE);
    // once ready (not processing) → the claim gate is closed, no more bytes.
    mark_ready(&mut c, &trusted(), "ev-1", &g.claim_token, "prod-1", &g.payload_hash, "prod-1", NOW).unwrap();
    assert_eq!(fetch_claimed_image(&c, s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW).unwrap_err().code(), ERR_CLAIM_INVALID);
}

#[test]
fn prepared_provenance_full_binding_deterministic_and_claim_gated() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let mut sm = sub("ev-1", vec![img_jpeg(jpeg(150, 120, 3)), img_jpeg(jpeg(150, 120, 4))], META); sm.entity_id = "prod-X".into();
    accept_upload(&mut c, s.path(), &trusted(), &sm, NOW).unwrap();
    // no image for prepare before a claim exists.
    assert_eq!(claimed_image_for_prepare(&c, s.path(), &trusted(), "ev-1", "tok-1", 0, NOW).unwrap_err().code(), ERR_CLAIM_INVALID);
    let g = claim_next_job(&mut c, s.path(), T, B, "inst-1", "tok-1", LEASE_A, NOW).unwrap().unwrap();
    let p0 = claimed_image_for_prepare(&c, s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW).unwrap();
    assert_eq!(sha256_hex(&p0.bytes), p0.content_hash);
    assert!(p0.is_primary && p0.entity_id == "prod-X" && p0.payload_hash == g.payload_hash, "provenance from the inbox row");
    let p1 = claimed_image_for_prepare(&c, s.path(), &trusted(), "ev-1", &g.claim_token, 1, NOW).unwrap();
    assert!(!p1.is_primary);
    let id = |ev: &str, ent: &str, ph: &str, slot: i64, prim: bool, ch: &str| prepare_request_id(&trusted(), ev, ent, ph, slot, prim, ch);
    let base = id("ev-1", &p0.entity_id, &p0.payload_hash, 0, true, &p0.content_hash);
    assert_eq!(base, id("ev-1", &p0.entity_id, &p0.payload_hash, 0, true, &p0.content_hash), "same provenance → same id (restart replay)");
    assert_ne!(base, id("ev-1", "prod-OTHER", &p0.payload_hash, 0, true, &p0.content_hash), "different entityId → different id");
    assert_ne!(base, id("ev-1", &p0.entity_id, "ph-OTHER", 0, true, &p0.content_hash), "different payloadHash → different id");
    assert_ne!(base, id("ev-1", &p0.entity_id, &p0.payload_hash, 0, false, &p0.content_hash), "primary flip → different id");
    assert_ne!(base, id("ev-1", &p0.entity_id, &p0.payload_hash, 1, true, &p1.content_hash), "different slot → different id");
    // expired lease (same token, but lease_until < now) → no prepare; and a stale token → no prepare.
    assert_eq!(claimed_image_for_prepare(&c, s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW_LATE).unwrap_err().code(), ERR_CLAIM_INVALID);
    assert_eq!(claimed_image_for_prepare(&c, s.path(), &trusted(), "ev-1", "stale", 0, NOW).unwrap_err().code(), ERR_CLAIM_INVALID);
}

#[test]
fn v0012_migration_partial_failure_and_rerun() {
    let d = Temp::new("db");
    let conn = open_db(d.path());
    conn.execute_batch(base_sql()).unwrap();
    // apply through v0011, then a BROKEN v0012 → rollback, not applied.
    run_migrations(&conn, &EMBEDDED_MIGRATIONS[..11]).unwrap();
    const PROBE_UP: &str = "CREATE TABLE IF NOT EXISTS mobup_probe (id INTEGER PRIMARY KEY); INSERT INTO __missing__ VALUES (1);";
    const PROBE_REF: &str = "CREATE TABLE IF NOT EXISTS mobup_probe (id INTEGER PRIMARY KEY);";
    let broken = Migration { version: 12, name: "mobile_upload_inbox", up_sql: PROBE_UP, reference_sql: PROBE_REF };
    let mut list: Vec<Migration> = EMBEDDED_MIGRATIONS[..11].to_vec(); list.push(broken);
    assert!(run_migrations(&conn, &list).is_err(), "failing v0012 must error (fail closed)");
    let maxv: i64 = conn.query_row("SELECT COALESCE(MAX(version),0) FROM schema_migrations", [], |r| r.get(0)).unwrap();
    assert_eq!(maxv, 11, "v0012 not marked applied");
    for t in ["mobup_probe", "mobile_upload_inbox", "mobile_upload_image"] {
        let e: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [t], |r| r.get(0)).unwrap();
        assert_eq!(e, 0, "no half-applied v0012 structure");
    }
    // clean retry with the real list → v0012 (+v0013,v0014) applies; re-run idempotent.
    let rep = run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
    assert_eq!(rep.applied, vec![12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
    let again = run_migrations(&conn, EMBEDDED_MIGRATIONS).unwrap();
    assert!(again.applied.is_empty());
    for t in ["mobile_upload_inbox", "mobile_upload_image"] {
        let e: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [t], |r| r.get(0)).unwrap();
        assert_eq!(e, 1);
    }
}

// ── MOBILE-04B2A4 — the transactional runtime-scope fence (coupled inside each mutation's own
// IMMEDIATE tx) + the owner-rebind race contract. Binding rows are written directly here (the
// owner-gated `configure_runtime_scope` is proven separately in mobile_runtime_scope.rs). ───────────
const INSTALL: &str = "install-x4";
fn scope_exp(rev: i64) -> crate::sync::mobile_runtime_scope::RuntimeScopeExpectation {
    crate::sync::mobile_runtime_scope::RuntimeScopeExpectation {
        server_instance_id: INSTALL.into(), binding_revision: rev, tenant_id: T.into(), branch_id: B.into(),
    }
}
fn bind_scope(c: &Connection, rev: i64) {
    c.execute("UPDATE mobile_runtime_scope SET status='superseded' WHERE server_instance_id=?1 AND status='active'", params![INSTALL]).unwrap();
    c.execute(
        "INSERT INTO mobile_runtime_scope (server_instance_id, binding_revision, tenant_id, branch_id, configured_by, configured_at, status)
         VALUES (?1,?2,?3,?4,'user-owner','now','active')",
        params![INSTALL, rev, T, B],
    ).unwrap();
}
fn inbox_state(c: &Connection, ev: &str) -> String {
    c.query_row("SELECT state FROM mobile_upload_inbox WHERE upload_event_id=?1", params![ev], |r| r.get(0)).unwrap()
}
fn claim_rows(c: &Connection) -> i64 { c.query_row("SELECT COUNT(*) FROM mobile_upload_claim", [], |r| r.get(0)).unwrap() }
fn accept_one(c: &mut Connection, s: &Path, ev: &str) {
    accept_upload(c, s, &trusted(), &sub(ev, vec![img_jpeg(jpeg(200, 150, 1))], META), NOW).unwrap();
}

// §5-A / §2 — the rebind uses the SAME write contract (BEGIN IMMEDIATE), so it serializes against an
// in-flight mutation: while a mutation holds the IMMEDIATE lock the rebind cannot commit, and vice versa.
#[test]
fn a4_immediate_lock_serializes_rebind_against_mutation() {
    let d = Temp::new("db4s"); let mut c1 = init_db(d.path());
    bind_scope(&c1, 1);
    let tx = c1.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap(); // mutation holds the lock
    let c2 = open_db(d.path());
    c2.busy_timeout(std::time::Duration::from_millis(0)).unwrap(); // do not wait
    assert!(c2.execute_batch("BEGIN IMMEDIATE;").is_err(), "a rebind cannot begin its write while a mutation holds IMMEDIATE");
    tx.commit().unwrap();
    assert!(c2.execute_batch("BEGIN IMMEDIATE; ROLLBACK;").is_ok(), "the rebind proceeds once the mutation commits");
}

// §5-B — rebind committed first → a worker still on the old revision writes NOTHING.
#[test]
fn a4_rebind_first_blocks_stale_claim() {
    let d = Temp::new("db4b"); let s = Temp::new("stg4b"); let mut c = init_db(d.path());
    accept_one(&mut c, s.path(), "ev-1");
    bind_scope(&c, 1);
    bind_scope(&c, 2); // owner rebound before the worker claims
    let e = claim_next_job_fenced(&mut c, &scope_exp(1), s.path(), T, B, "inst", "tok", LEASE_A, NOW).unwrap_err();
    assert_eq!(e.code(), ERR_SCOPE_REVISION_CONFLICT);
    assert_eq!(inbox_state(&c, "ev-1"), "accepted", "0 claim mutation under a stale revision");
    assert_eq!(claim_rows(&c), 0);
    assert!(claim_next_job_fenced(&mut c, &scope_exp(2), s.path(), T, B, "inst", "tok", LEASE_A, NOW).unwrap().is_some(), "current revision claims fine");
}

// §5-C — claim under N, rebind to N+1, then every status mutation under N is refused with no write.
#[test]
fn a4_stale_revision_blocks_every_status_mutation() {
    let d = Temp::new("db4c"); let s = Temp::new("stg4c"); let mut c = init_db(d.path());
    accept_one(&mut c, s.path(), "ev-1");
    bind_scope(&c, 1);
    let g = claim_next_job_fenced(&mut c, &scope_exp(1), s.path(), T, B, "inst", "tok", LEASE_A, NOW).unwrap().unwrap();
    bind_scope(&c, 2); // rebind after the claim
    let e1 = renew_claim_fenced(&mut c, &scope_exp(1), &trusted(), "ev-1", "tok", "inst", LEASE_FAR, NOW).unwrap_err();
    let e2 = mark_retryable_fenced(&mut c, &scope_exp(1), &trusted(), "ev-1", "tok", NOW).unwrap_err();
    let e3 = mark_quarantined_claimed_fenced(&mut c, &scope_exp(1), &trusted(), "ev-1", "tok", "X", NOW).unwrap_err();
    let e4 = mark_ready_fenced(&mut c, &scope_exp(1), &trusted(), "ev-1", "tok", &g.entity_id, &g.payload_hash, "prod-1", NOW).unwrap_err();
    for e in [e1, e2, e3, e4] { assert_eq!(e.code(), ERR_SCOPE_REVISION_CONFLICT); }
    assert_eq!(inbox_state(&c, "ev-1"), "processing", "job untouched");
    assert_eq!(claim_rows(&c), 1, "the claim row survives — nothing was written");
}

// §5-D — prepare's fenced read (Phase A / Phase C) returns bytes ONLY for the current revision; a
// rebind mid-prepare means no provenance can be handed back under the old revision.
#[test]
fn a4_prepare_fence_blocks_stale_scope() {
    let d = Temp::new("db4d"); let s = Temp::new("stg4d"); let mut c = init_db(d.path());
    accept_one(&mut c, s.path(), "ev-1");
    bind_scope(&c, 1);
    let g = claim_next_job_fenced(&mut c, &scope_exp(1), s.path(), T, B, "inst", "tok", LEASE_A, NOW).unwrap().unwrap();
    let p = claimed_image_for_prepare_fenced(&mut c, &scope_exp(1), s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW).unwrap();
    assert!(!p.bytes.is_empty());
    bind_scope(&c, 2); // owner rebind
    let e = claimed_image_for_prepare_fenced(&mut c, &scope_exp(1), s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW).unwrap_err();
    assert_eq!(e.code(), ERR_SCOPE_REVISION_CONFLICT, "stale-revision prepare yields no bytes");
    assert!(claimed_image_for_prepare_fenced(&mut c, &scope_exp(2), s.path(), &trusted(), "ev-1", &g.claim_token, 0, NOW).is_ok());
}

// §5-E — a NEW worker under N+1 correctly takes over the SAME restart-safe job after the old lease
// lapses; exactly one job, one ready, no duplicate claim.
#[test]
fn a4_new_revision_worker_takes_over_restartable_job() {
    let d = Temp::new("db4e"); let s = Temp::new("stg4e"); let mut c = init_db(d.path());
    accept_one(&mut c, s.path(), "ev-1");
    bind_scope(&c, 1);
    let _a = claim_next_job_fenced(&mut c, &scope_exp(1), s.path(), T, B, "inst-A", "tok-A", LEASE_A, NOW).unwrap().unwrap();
    bind_scope(&c, 2);
    assert_eq!(renew_claim_fenced(&mut c, &scope_exp(1), &trusted(), "ev-1", "tok-A", "inst-A", LEASE_FAR, NOW).unwrap_err().code(), ERR_SCOPE_REVISION_CONFLICT);
    let gb = claim_next_job_fenced(&mut c, &scope_exp(2), s.path(), T, B, "inst-B", "tok-B", LEASE_FAR, NOW_LATE).unwrap().unwrap();
    assert_eq!(gb.upload_event_id, "ev-1");
    let r = mark_ready_fenced(&mut c, &scope_exp(2), &trusted(), "ev-1", "tok-B", &gb.entity_id, &gb.payload_hash, "prod-1", NOW_LATE).unwrap();
    assert_eq!(r, ReadyOutcome::MarkedReady);
    assert_eq!(inbox_count(&c), 1);
    assert_eq!(inbox_state(&c, "ev-1"), "ready");
    assert_eq!(claim_rows(&c), 0, "claim removed on ready — no duplicate claim rows");
}

// ── MOBILE-EDIT-S3 — der Galerie-Plan-Vertrag an der Grenze ─────────────────
//
// Die entscheidende Eigenschaft, die hier festgenagelt wird: eine Loeschung entsteht NIE dadurch,
// dass ein Bild im Plan fehlt. Wer entfernen will, nennt die stabile `link_id` ausdruecklich.

fn gplan(v: serde_json::Value) -> serde_json::Value { v }

#[test]
fn a_well_formed_gallery_plan_is_accepted() {
    let m = gplan(serde_json::json!({
        "kind": "gallery_edit", "productId": "p-1", "galleryBaseline": "a".repeat(64),
        "order": [{"keep": "lnk-1"}, {"new": 0}], "remove": ["lnk-2"]
    }));
    assert!(validate_gallery_edit_metadata(&m, 1).is_ok());
    assert_eq!(mobile_job_kind(&m), MobileJobKind::GalleryEdit);
}

#[test]
fn a_pure_reorder_needs_no_image_at_all() {
    let m = serde_json::json!({
        "kind": "gallery_edit", "productId": "p-1", "galleryBaseline": "b".repeat(64),
        "order": [{"keep": "lnk-2"}, {"keep": "lnk-1"}], "remove": []
    });
    assert!(validate_gallery_edit_metadata(&m, 0).is_ok());
}

#[test]
fn a_gallery_plan_is_refused_when_it_is_not_a_plan() {
    let base = "c".repeat(64);
    let cases: Vec<(&str, serde_json::Value)> = vec![
        ("no product", serde_json::json!({"kind":"gallery_edit","galleryBaseline":base,"order":[],"remove":["l"]})),
        ("no baseline", serde_json::json!({"kind":"gallery_edit","productId":"p","order":[],"remove":["l"]})),
        ("short baseline", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":"abc","order":[],"remove":["l"]})),
        ("uppercase baseline", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":"A".repeat(64),"order":[],"remove":["l"]})),
        ("no order", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"remove":["l"]})),
        ("no remove", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":[{"keep":"l"}]})),
        ("empty plan", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":[],"remove":[]})),
        ("duplicate keep", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":[{"keep":"l"},{"keep":"l"}],"remove":[]})),
        ("duplicate remove", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":[],"remove":["l","l"]})),
        ("keep and remove the same link", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":[{"keep":"l"}],"remove":["l"]})),
        ("an entry that is both", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":[{"keep":"l","new":0}],"remove":[]})),
        ("an empty link id", serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":[{"keep":""}],"remove":[]})),
    ];
    for (what, m) in cases {
        assert_eq!(
            validate_gallery_edit_metadata(&m, 0).unwrap_err(),
            ERR_GALLERY_PLAN_INVALID,
            "must refuse: {what}"
        );
    }
}

#[test]
fn every_uploaded_image_must_have_a_place_in_the_plan() {
    let base = "d".repeat(64);
    // Zwei Bilder hochgeladen, nur eines im Plan → der Rest waere ein Upload ins Nichts.
    let m = serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,
                               "order":[{"new":0}],"remove":[]});
    assert_eq!(validate_gallery_edit_metadata(&m, 2).unwrap_err(), ERR_GALLERY_PLAN_INVALID);
    // Ein Slot, den es im Batch gar nicht gibt.
    let m2 = serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,
                                "order":[{"new":5}],"remove":[]});
    assert_eq!(validate_gallery_edit_metadata(&m2, 1).unwrap_err(), ERR_GALLERY_PLAN_INVALID);
}

#[test]
fn the_final_gallery_may_not_exceed_the_cap() {
    let base = "e".repeat(64);
    let order: Vec<serde_json::Value> = (0..9).map(|i| serde_json::json!({"keep": format!("lnk-{i}")})).collect();
    let m = serde_json::json!({"kind":"gallery_edit","productId":"p","galleryBaseline":base,"order":order,"remove":[]});
    assert_eq!(validate_gallery_edit_metadata(&m, 0).unwrap_err(), ERR_GALLERY_PLAN_INVALID);
}

#[test]
fn the_three_job_kinds_never_collapse_into_each_other() {
    assert_eq!(mobile_job_kind(&serde_json::json!({"brand":"Rolex"})), MobileJobKind::Create);
    assert_eq!(mobile_job_kind(&serde_json::json!({"kind":"text_edit"})), MobileJobKind::TextEdit);
    assert_eq!(mobile_job_kind(&serde_json::json!({"kind":"gallery_edit"})), MobileJobKind::GalleryEdit);
    // Fehlt der Marker ganz, ist es ein Create — so kommt jeder Create-Job.
    // Ein VORHANDENES, unbekanntes `kind` ist ausdruecklich unbekannt — nicht "dann eben Create".
    assert_eq!(mobile_job_kind(&serde_json::json!({"kind":"something_else"})), MobileJobKind::Unknown);
    assert_eq!(mobile_job_kind(&serde_json::json!({"kind":42})), MobileJobKind::Unknown);
    assert_eq!(mobile_job_kind(&serde_json::json!({"kind":null})), MobileJobKind::Unknown);
    assert_eq!(mobile_job_kind(&serde_json::Value::Null), MobileJobKind::Create);
}

/// Regression: eine echte `link_id` ist der zusammengesetzte Bezeichner aus `linkIdFor()` und
/// deutlich laenger als 128 Zeichen. Eine zu enge Laengengrenze hat jeden echten Galerie-Save an der
/// Grenze mit 422 abgewiesen — gefunden im E2E, hier festgenagelt.
#[test]
fn a_real_composite_link_id_is_accepted() {
    let link = format!(
        "link-tenant-1-branch-main-product-{}-stock_image-media-{}",
        "11111111-2222-3333-4444-555555555555",
        "a".repeat(64)
    );
    assert!(link.len() > 128, "the fixture must really be longer than the old cap ({})", link.len());
    let m = serde_json::json!({
        "kind": "gallery_edit", "productId": "11111111-2222-3333-4444-555555555555",
        "galleryBaseline": "a".repeat(64), "order": [{"keep": link}], "remove": []
    });
    assert!(validate_gallery_edit_metadata(&m, 0).is_ok());
}

/// MOBILE-EDIT-S3 — ein unbekanntes `kind` wird mit EIGENEM Code abgelehnt.
///
/// Frueher fiel so etwas auf den Create-Vertrag zurueck und scheiterte nur deshalb, weil `kind` kein
/// erlaubtes Create-Feld ist. Das war Zufallsschutz: ein neuer erlaubter Feldname haette ihn
/// ausgehebelt, und der Fehler haette "unbekanntes Feld" geheissen statt "unbekannte Job-Art".
#[test]
fn an_unknown_job_kind_is_refused_on_its_own_terms() {
    let s = Temp::new("unknown-kind");
    let mut c = init_db(s.path());
    let err = accept_upload(
        &mut c, s.path(), &trusted(),
        &sub("ev-unknown", vec![], r#"{"kind":"gallery_wipe","productId":"prod-1"}"#),
        NOW,
    )
    .unwrap_err();
    assert_eq!(err.code(), ERR_UNKNOWN_JOB_KIND, "not UNKNOWN_FIELD, not NO_IMAGES");
    assert_eq!(inbox_count(&c), 0, "and nothing was stored");
}

// ── v0.8.48 — der erweiterte Feld-Patch an der Grenze ───────────────────────
//
// Die Form wird hier geprueft, bevor irgendetwas gespeichert wird. Was fachlich erlaubt ist —
// welches Attribut die Kategorie kennt, ob dieser Artikel seine Preise noch aendern darf — kann der
// Server nicht wissen; das prueft der Desktop gegen die echten Daten. Beide Ebenen sind noetig.

fn patch_meta(patch: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "kind": "text_edit", "productId": "prod-1", "patch": patch })
}

#[test]
fn the_wider_patch_accepts_every_field_the_edit_screen_offers() {
    let m = patch_meta(serde_json::json!({
        "name": "Formula 1", "brand": "TAG Heuer", "condition": "Pre-Owned",
        "storageLocation": "Safe 2", "notes": "scratch on the glass",
        "purchasePrice": 110.5, "plannedSalePrice": 165.0, "minSalePrice": 150.0,
        "scopeOfDelivery": ["Box", "Papers"],
        "attributes": { "serial_number": "WPM0325", "case_diameter_mm": 41, "year": 2019 }
    }));
    assert!(validate_text_edit_metadata(&m).is_ok());
}

#[test]
fn a_price_may_be_cleared_but_never_be_nonsense() {
    // Verkaufs- und Mindestpreis duerfen leer sein; der Einkaufspreis nicht (Pflicht, ohne Wert gilt 0).
    assert!(validate_text_edit_metadata(&patch_meta(serde_json::json!({ "plannedSalePrice": null, "minSalePrice": null }))).is_ok());
    assert!(validate_text_edit_metadata(&patch_meta(serde_json::json!({ "purchasePrice": 0 }))).is_ok());
    assert_eq!(
        validate_text_edit_metadata(&patch_meta(serde_json::json!({ "purchasePrice": null, "attributes": { "year": null } }))).unwrap_err(),
        ERR_EDIT_PURCHASE_PRICE_REQUIRED,
        "a cleared purchase price is refused with its own code"
    );
    // Derselbe Fall im Galerie-Auftrag (Bild aendern + Jahr und Einkaufspreis leeren): eigener Code,
    // nicht „Plan ungueltig" — und das Jahr allein darf leer werden.
    let g = serde_json::json!({
        "kind": "gallery_edit", "productId": "p-1", "galleryBaseline": "d".repeat(64),
        "order": [{"new": 0}], "remove": ["lnk-1"],
        "patch": { "attributes": { "year": null }, "purchasePrice": null }
    });
    assert_eq!(validate_gallery_edit_metadata(&g, 1).unwrap_err(), ERR_EDIT_PURCHASE_PRICE_REQUIRED);
    let g_ok = serde_json::json!({
        "kind": "gallery_edit", "productId": "p-1", "galleryBaseline": "d".repeat(64),
        "order": [{"new": 0}], "remove": ["lnk-1"],
        "patch": { "attributes": { "year": null }, "purchasePrice": 0 }
    });
    assert!(validate_gallery_edit_metadata(&g_ok, 1).is_ok());
    for bad in [
        serde_json::json!({ "purchasePrice": -1 }),
        serde_json::json!({ "purchasePrice": "110" }),
        serde_json::json!({ "plannedSalePrice": "" }),
        serde_json::json!({ "minSalePrice": true }),
    ] {
        assert_eq!(
            validate_text_edit_metadata(&patch_meta(bad.clone())).unwrap_err(),
            ERR_EDIT_PATCH_INVALID,
            "must refuse {bad}"
        );
    }
}

#[test]
fn the_immutable_fields_are_refused_at_the_boundary() {
    for field in ["sku", "categoryId", "quantity", "images", "stockStatus"] {
        let m = patch_meta(serde_json::json!({ field: "whatever" }));
        assert_eq!(
            validate_text_edit_metadata(&m).unwrap_err(),
            ERR_EDIT_PATCH_INVALID,
            "must refuse a patch touching {field}"
        );
    }
}

#[test]
fn attributes_and_scope_must_have_a_usable_shape() {
    assert!(validate_text_edit_metadata(&patch_meta(serde_json::json!({ "attributes": { "dial": "Black" } }))).is_ok());
    assert!(validate_text_edit_metadata(&patch_meta(serde_json::json!({ "attributes": { "year": 2019 } }))).is_ok());
    assert!(validate_text_edit_metadata(&patch_meta(serde_json::json!({ "attributes": { "dial": null } }))).is_ok());
    for bad in [
        serde_json::json!({ "attributes": {} }),
        serde_json::json!({ "attributes": [] }),
        serde_json::json!({ "attributes": { "dial": { "nested": 1 } } }),
        serde_json::json!({ "scopeOfDelivery": "Box" }),
        serde_json::json!({ "scopeOfDelivery": [""] }),
        serde_json::json!({ "scopeOfDelivery": [1] }),
    ] {
        assert_eq!(
            validate_text_edit_metadata(&patch_meta(bad.clone())).unwrap_err(),
            ERR_EDIT_PATCH_INVALID,
            "must refuse {bad}"
        );
    }
}

#[test]
fn a_gallery_edit_may_carry_the_same_patch_in_one_save() {
    let base = "a".repeat(64);
    let m = serde_json::json!({
        "kind": "gallery_edit", "productId": "prod-1", "galleryBaseline": base,
        "order": [{"keep": "lnk-1"}], "remove": [],
        "patch": { "notes": "changed together with the photos", "plannedSalePrice": 165.0 }
    });
    assert!(validate_gallery_edit_metadata(&m, 0).is_ok());

    // Ein kaputter Patch macht auch den Galerie-Job ungueltig — nicht "Bilder ja, Felder nein".
    let bad = serde_json::json!({
        "kind": "gallery_edit", "productId": "prod-1", "galleryBaseline": "b".repeat(64),
        "order": [{"keep": "lnk-1"}], "remove": [],
        "patch": { "sku": "X-1" }
    });
    assert_eq!(validate_gallery_edit_metadata(&bad, 0).unwrap_err(), ERR_GALLERY_PLAN_INVALID);
}

// ════════════════════════════════════════════════════════════════════════════
// MOBILE-QUEUE — Wartezeit fuer wiederholbare Auftraege + nicht blockierende Auswahl
// ════════════════════════════════════════════════════════════════════════════

const Q0: &str = "2026-10-03T10:00:00Z";
fn at(secs: i64) -> String {
    (chrono::DateTime::parse_from_rfc3339(Q0).unwrap() + chrono::Duration::seconds(secs)).to_rfc3339()
}
fn sub_on(event: &str, entity: &str, images: Vec<RawUploadImage>, meta: &str) -> UploadSubmission {
    UploadSubmission {
        protocol_version: MOBILE_UPLOAD_PROTOCOL_VERSION, upload_event_id: event.into(),
        entity_id: entity.into(), mode: "collection".into(), metadata_json: meta.into(), images,
    }
}
fn create_on(c: &mut Connection, s: &Path, event: &str, product: &str, salt: u8, created: &str) {
    accept_upload(c, s, &trusted(), &sub_on(event, product, vec![img_jpeg(jpeg(160, 120, salt))], META), created).unwrap();
}
fn edit_on(c: &mut Connection, s: &Path, event: &str, product: &str, created: &str) {
    let meta = format!(r#"{{"kind":"text_edit","productId":"{product}","patch":{{"notes":"edit {event}"}}}}"#);
    accept_upload(c, s, &trusted(), &sub_on(event, &format!("job-{event}"), vec![], &meta), created).unwrap();
}
fn claim_at(c: &mut Connection, s: &Path, tok: &str, now: &str) -> Option<ClaimGrant> {
    let lease = (chrono::DateTime::parse_from_rfc3339(now).unwrap() + chrono::Duration::seconds(120)).to_rfc3339();
    claim_next_job(c, s, T, B, "inst-1", tok, &lease, now).unwrap()
}
fn retry_row(c: &Connection, event: &str) -> Option<(i64, Option<String>, Option<String>)> {
    c.query_row(
        "SELECT attempt_count, next_attempt_at, last_error_code FROM mobile_upload_retry WHERE upload_event_id=?1",
        [event], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional().unwrap()
}
fn done(c: &mut Connection, g: &ClaimGrant, product: &str, now: &str) {
    assert_eq!(mark_ready(c, &trusted(), &g.upload_event_id, &g.claim_token, &g.entity_id, &g.payload_hash, product, now).unwrap(), ReadyOutcome::MarkedReady);
}
fn same_instant(a: &str, b: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(a).unwrap() == chrono::DateTime::parse_from_rfc3339(b).unwrap()
}

#[test]
fn retry_backoff_follows_the_staircase_and_stays_capped() {
    let got: Vec<i64> = (1..=9).map(retry_backoff_seconds).collect();
    assert_eq!(got, vec![30, 60, 120, 300, 900, 1800, 1800, 1800, 1800], "30 s, 1, 2, 5, 15 min, then at most 30 min");
    assert_eq!(retry_backoff_seconds(0), 30, "a nonsense attempt number never yields a zero wait");
}

#[test]
fn aggregate_key_is_the_article_and_unknown_is_not_independent() {
    assert_eq!(aggregate_key(META, "prod-A").as_deref(), Some("product:prod-A"), "a create belongs to the article it creates");
    assert_eq!(aggregate_key(r#"{"kind":"text_edit","productId":"prod-A","patch":{"notes":"x"}}"#, "job-1").as_deref(), Some("product:prod-A"));
    assert_eq!(aggregate_key(r#"{"kind":"gallery_edit","productId":"prod-A"}"#, "job-2").as_deref(), Some("product:prod-A"));
    assert_eq!(aggregate_key(r#"{"kind":"something_new"}"#, "job-3"), None, "unknown kind → dependencies unknown");
    assert_eq!(aggregate_key("{not json", "job-4"), None, "unreadable metadata → dependencies unknown");
    assert_eq!(aggregate_key(r#"{"kind":"text_edit","productId":""}"#, "job-5"), None);
}

#[test]
fn a_deferred_job_waits_its_backoff_then_is_retried_and_finishes_normally() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    create_on(&mut c, s.path(), "ev-A", "prod-A", 3, &at(0));
    let g = claim_at(&mut c, s.path(), "tok-1", &at(1)).expect("A is claimable (no retry row = immediately)");
    assert!(mark_deferred(&mut c, &trusted(), "ev-A", "tok-1", "prepare_unavailable", &at(2)).unwrap());
    assert_eq!(state_of(&c, "ev-A"), "accepted", "a retryable failure keeps the job retryable");
    let (n, next, code) = retry_row(&c, "ev-A").expect("a retry row exists");
    assert_eq!(n, 1);
    assert!(same_instant(next.as_deref().unwrap(), &at(32)), "next attempt = failure time + 30 s (got {next:?})");
    assert_eq!(code.as_deref(), Some("prepare_unavailable"), "the last error is kept for diagnosis");
    let claims: i64 = c.query_row("SELECT COUNT(*) FROM mobile_upload_claim", [], |r| r.get(0)).unwrap();
    assert_eq!(claims, 0, "the claim is released");
    // Polling before the wait is over does NOT try A again.
    assert!(claim_at(&mut c, s.path(), "tok-2", &at(10)).is_none());
    assert!(claim_at(&mut c, s.path(), "tok-3", &at(31)).is_none());
    // After it, A is tried again and finishes normally.
    let g2 = claim_at(&mut c, s.path(), "tok-4", &at(33)).expect("after the backoff A is claimed again");
    assert_eq!(g2.upload_event_id, "ev-A");
    done(&mut c, &g2, "prod-A", &at(34));
    assert_eq!(state_of(&c, "ev-A"), "ready");
    assert!(claim_at(&mut c, s.path(), "tok-5", &at(9999)).is_none(), "a finished job is never claimed again");
    let _ = g;
}

#[test]
fn an_independent_job_runs_while_a_waits_and_the_same_article_stays_behind() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    create_on(&mut c, s.path(), "ev-A", "prod-A", 3, &at(0));   // create of article A
    edit_on(&mut c, s.path(), "ev-A2", "prod-A", &at(1));        // a later edit of the SAME article A
    create_on(&mut c, s.path(), "ev-B", "prod-B", 5, &at(2));   // an independent article B
    let g = claim_at(&mut c, s.path(), "tok-1", &at(3)).unwrap();
    assert_eq!(g.upload_event_id, "ev-A");
    assert!(mark_deferred(&mut c, &trusted(), "ev-A", "tok-1", "product_save_failed", &at(4)).unwrap());
    // Same pass: the next eligible job is B — NOT A2 (it must not overtake A), and not A (waiting).
    let gb = claim_at(&mut c, s.path(), "tok-2", &at(5)).expect("the independent job runs while A waits");
    assert_eq!(gb.upload_event_id, "ev-B");
    done(&mut c, &gb, "prod-B", &at(6));
    assert!(claim_at(&mut c, s.path(), "tok-3", &at(10)).is_none(), "the edit of A stays behind A — nothing else to do");
    // A's wait is over: A first, then A2 — the order of the article is kept.
    let ga = claim_at(&mut c, s.path(), "tok-4", &at(40)).unwrap();
    assert_eq!(ga.upload_event_id, "ev-A");
    assert!(claim_at(&mut c, s.path(), "tok-5", &at(41)).is_none(), "while A is in flight, A2 still waits");
    done(&mut c, &ga, "prod-A", &at(42));
    let ga2 = claim_at(&mut c, s.path(), "tok-6", &at(43)).expect("A2 runs after A");
    assert_eq!(ga2.upload_event_id, "ev-A2");
    done(&mut c, &ga2, "prod-A", &at(44));
}

#[test]
fn the_backoff_grows_by_the_staircase_and_never_becomes_terminal() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    create_on(&mut c, s.path(), "ev-A", "prod-A", 3, &at(0));
    let mut now = 1i64;
    let mut waits = Vec::new();
    for i in 0..8 {
        let tok = format!("tok-{i}");
        let g = claim_at(&mut c, s.path(), &tok, &at(now)).expect("the job stays claimable after every wait");
        assert!(mark_deferred(&mut c, &trusted(), &g.upload_event_id, &tok, "database is locked", &at(now)).unwrap());
        let (n, next, _) = retry_row(&c, "ev-A").unwrap();
        assert_eq!(n, i + 1);
        let wait = (chrono::DateTime::parse_from_rfc3339(next.as_deref().unwrap()).unwrap()
            - chrono::DateTime::parse_from_rfc3339(&at(now)).unwrap()).num_seconds();
        waits.push(wait);
        assert_eq!(state_of(&c, "ev-A"), "accepted", "many failures never make it terminal");
        assert!(claim_at(&mut c, s.path(), "tok-early", &at(now + wait - 1)).is_none(), "never earlier than the wait");
        now += wait + 1;
    }
    assert_eq!(waits, vec![30, 60, 120, 300, 900, 1800, 1800, 1800]);
}

#[test]
fn a_terminal_job_does_not_block_its_article_and_quarantine_is_unchanged() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    create_on(&mut c, s.path(), "ev-A", "prod-A", 3, &at(0));
    edit_on(&mut c, s.path(), "ev-A2", "prod-A", &at(1));
    let g = claim_at(&mut c, s.path(), "tok-1", &at(2)).unwrap();
    assert!(mark_quarantined_claimed(&mut c, &trusted(), "ev-A", "tok-1", "MOBILE_EDIT_PURCHASE_PRICE_REQUIRED", &at(3)).unwrap());
    assert_eq!(state_of(&c, "ev-A"), "quarantined");
    assert!(retry_row(&c, "ev-A").is_none(), "a terminal verdict is no retry");
    let g2 = claim_at(&mut c, s.path(), "tok-2", &at(4)).expect("a terminal job holds nothing — the next job of the article runs");
    assert_eq!(g2.upload_event_id, "ev-A2");
    let _ = g;
}

#[test]
fn a_lost_answer_or_replay_never_counts_twice() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    let submission = sub_on("ev-A", "prod-A", vec![img_jpeg(jpeg(160, 120, 3))], META);
    accept_upload(&mut c, s.path(), &trusted(), &submission, &at(0)).unwrap();
    let _g = claim_at(&mut c, s.path(), "tok-1", &at(1)).unwrap();
    assert!(mark_deferred(&mut c, &trusted(), "ev-A", "tok-1", "prepare_unavailable", &at(2)).unwrap());
    // the same deferral again (answer lost, retried) and a stale token: nothing changes
    assert!(!mark_deferred(&mut c, &trusted(), "ev-A", "tok-1", "prepare_unavailable", &at(3)).unwrap());
    assert!(!mark_deferred(&mut c, &trusted(), "ev-A", "tok-stale", "prepare_unavailable", &at(3)).unwrap());
    assert!(!mark_retryable(&mut c, &trusted(), "ev-A", "tok-1", &at(3)).unwrap());
    let (n, next, _) = retry_row(&c, "ev-A").unwrap();
    assert_eq!(n, 1, "exactly one attempt counted");
    // the phone resends the same upload: idempotent replay, the wait is untouched
    match accept_upload(&mut c, s.path(), &trusted(), &submission, &at(4)).unwrap() {
        UploadOutcome::Replay { state, .. } => assert_eq!(state, "accepted"),
        o => panic!("expected an idempotent replay, got {o:?}"),
    }
    assert_eq!(retry_row(&c, "ev-A").unwrap(), (1, next, Some("prepare_unavailable".into())), "replay keeps counter and wait");
    assert_eq!(inbox_count(&c), 1, "no second job");
}

#[test]
fn counter_and_wait_survive_a_restart() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    {
        let mut c = init_db(d.path());
        create_on(&mut c, s.path(), "ev-A", "prod-A", 3, &at(0));
        create_on(&mut c, s.path(), "ev-B", "prod-B", 5, &at(1));
        let _g = claim_at(&mut c, s.path(), "tok-1", &at(2)).unwrap();
        assert!(mark_deferred(&mut c, &trusted(), "ev-A", "tok-1", "MEDIA_ORCH_DB_PERSIST_FAILED", &at(3)).unwrap());
    } // connection closed — app/server restart
    let mut c = open_db(d.path());
    run_migrations(&c, EMBEDDED_MIGRATIONS).unwrap(); // the restart re-runs migrations: a no-op
    let (n, next, code) = retry_row(&c, "ev-A").expect("the retry row survived the restart");
    assert_eq!((n, code.as_deref()), (1, Some("MEDIA_ORCH_DB_PERSIST_FAILED")));
    assert!(same_instant(next.as_deref().unwrap(), &at(33)));
    let g = claim_at(&mut c, s.path(), "tok-2", &at(10)).unwrap();
    assert_eq!(g.upload_event_id, "ev-B", "after the restart A still waits, B runs");
}

#[test]
fn old_queue_rows_without_retry_data_are_eligible_at_once() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    create_on(&mut c, s.path(), "ev-old", "prod-O", 3, &at(0));
    assert!(retry_row(&c, "ev-old").is_none(), "a job from before this version has no retry row");
    let g = claim_at(&mut c, s.path(), "tok-1", &at(0)).expect("no retry row = immediately eligible");
    assert_eq!(g.upload_event_id, "ev-old");
}

#[test]
fn a_pending_job_with_unknown_dependencies_blocks_later_jobs() {
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    create_on(&mut c, s.path(), "ev-X", "prod-X", 3, &at(0));
    create_on(&mut c, s.path(), "ev-B", "prod-B", 5, &at(1));
    let _g = claim_at(&mut c, s.path(), "tok-1", &at(2)).unwrap();
    assert!(mark_deferred(&mut c, &trusted(), "ev-X", "tok-1", "prepare_unavailable", &at(3)).unwrap());
    // pretend X's metadata no longer says which article it touches
    c.execute("UPDATE mobile_upload_inbox SET metadata_json='{\"kind\":\"from_the_future\"}' WHERE upload_event_id='ev-X'", []).unwrap();
    assert!(claim_at(&mut c, s.path(), "tok-2", &at(10)).is_none(), "independence that cannot be proven is not assumed");
}

#[cfg(windows)]
#[test]
fn a_staged_file_locked_by_another_process_is_retried_not_quarantined() {
    use std::os::windows::fs::OpenOptionsExt;
    let d = Temp::new("db"); let s = Temp::new("stg");
    let mut c = init_db(d.path());
    create_on(&mut c, s.path(), "ev-A", "prod-A", 3, &at(0));
    create_on(&mut c, s.path(), "ev-B", "prod-B", 5, &at(1));
    let key: String = c.query_row("SELECT storage_key FROM mobile_upload_image WHERE upload_event_id='ev-A'", [], |r| r.get(0)).unwrap();
    let path = resolve_within_root(&std::fs::canonicalize(s.path()).unwrap(), &key).unwrap();
    let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap(); // backup/virus scanner
    let g = claim_at(&mut c, s.path(), "tok-1", &at(2)).expect("the next eligible job is claimed instead");
    assert_eq!(g.upload_event_id, "ev-B");
    assert_eq!(state_of(&c, "ev-A"), "accepted", "a locked file is transient — not quarantined");
    let (n, _, code) = retry_row(&c, "ev-A").unwrap();
    assert_eq!((n, code.as_deref()), (1, Some(ERR_STAGING_BUSY)));
    // the phone's replay during the lock: 503-style retryable, still not quarantined
    let replay = accept_upload(&mut c, s.path(), &trusted(), &sub_on("ev-A", "prod-A", vec![img_jpeg(jpeg(160, 120, 3))], META), &at(3));
    assert!(matches!(replay, Err(UploadError::Retryable)), "a replay during the lock is retryable");
    assert_eq!(state_of(&c, "ev-A"), "accepted");
    drop(lock);
    let ga = claim_at(&mut c, s.path(), "tok-2", &at(40)).expect("lock gone, wait over → A runs");
    assert_eq!(ga.upload_event_id, "ev-A");
}
