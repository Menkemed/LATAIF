// ════════════════════════════════════════════════════════════════════════════
// AI-OPT 1d — the local AI usage meter.
//
// One small file in the data root, `ai-usage.json`, holding ONE aggregate per month and
// (feature, model): calls, calls saved by reuse, input and output tokens. Nothing per call is kept,
// no prompt, no image, no product id, no key — the file stays a few kilobytes forever and goes into
// every backup with the rest of the data root.
//
// Writers: the Rust AI route (identify for PC2 and phone) and the renderer (desktop AI calls) via the
// `ai_usage_record` command. One process-wide lock serialises the read-modify-write; the file is
// replaced atomically (temp file + rename), so a crash leaves the previous complete file.
// A broken or unreadable file never blocks an AI call: recording is best-effort and returns.
// ════════════════════════════════════════════════════════════════════════════
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Mutex;

pub const FILE_NAME: &str = "ai-usage.json";
static LOCK: Mutex<()> = Mutex::new(());

/// Only short, known-shaped labels are accepted (no free text can grow the file or carry data).
fn label_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 48 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn month_now() -> String {
    chrono::Utc::now().format("%Y-%m").to_string()
}

/// Adds one call (or one saved call when `reused`) to the month's aggregate. Best-effort.
pub fn record(dir: &Path, feature: &str, model: &str, input_tokens: u64, output_tokens: u64, reused: bool) -> Result<(), String> {
    record_in_month(dir, &month_now(), feature, model, input_tokens, output_tokens, reused)
}

pub fn record_in_month(dir: &Path, month: &str, feature: &str, model: &str, input_tokens: u64, output_tokens: u64, reused: bool) -> Result<(), String> {
    if !label_ok(feature) || !label_ok(model) {
        return Err("AI_USAGE_LABEL_INVALID".into());
    }
    // Plausibility caps: a single call never reports more than this; anything bigger is a bug.
    let input_tokens = input_tokens.min(2_000_000);
    let output_tokens = output_tokens.min(2_000_000);
    let _guard = LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let path = dir.join(FILE_NAME);
    let mut root: Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .filter(|v: &Value| v.get("months").map(|m| m.is_object()).unwrap_or(false))
        .unwrap_or_else(|| json!({ "version": 1, "months": {} }));
    let months = root.get_mut("months").and_then(|m| m.as_object_mut()).ok_or("AI_USAGE_SHAPE")?;
    let m = months.entry(month.to_string()).or_insert_with(|| Value::Object(Map::new()));
    let m = m.as_object_mut().ok_or("AI_USAGE_SHAPE")?;
    let key = format!("{feature}|{model}");
    let e = m.entry(key).or_insert_with(|| json!({ "calls": 0, "reused": 0, "input_tokens": 0, "output_tokens": 0 }));
    let add = |e: &mut Value, k: &str, n: u64| {
        let cur = e.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
        e[k] = json!(cur.saturating_add(n));
    };
    if reused {
        add(e, "reused", 1);
    } else {
        add(e, "calls", 1);
        add(e, "input_tokens", input_tokens);
        add(e, "output_tokens", output_tokens);
    }
    let text = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{FILE_NAME}.tmp"));
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

/// The whole meter (small by construction). A missing or broken file reads as empty.
pub fn read(dir: &Path) -> Value {
    let _guard = LOCK.lock().unwrap_or_else(|p| p.into_inner());
    std::fs::read_to_string(dir.join(FILE_NAME))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| v.get("months").map(|m| m.is_object()).unwrap_or(false))
        .unwrap_or_else(|| json!({ "version": 1, "months": {} }))
}

/// Token counts of an OpenAI chat/embeddings response (`usage.prompt_tokens` / `completion_tokens`).
pub fn tokens_of(body: &Value) -> (u64, u64) {
    let u = body.get("usage");
    let p = u.and_then(|u| u.get("prompt_tokens")).and_then(|v| v.as_u64()).unwrap_or(0);
    let c = u.and_then(|u| u.get("completion_tokens")).and_then(|v| v.as_u64()).unwrap_or(0);
    (p, c)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("lataif-ai-usage-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn aggregates_per_month_feature_and_model() {
        let d = tmpdir("agg");
        record_in_month(&d, "2026-11", "identify", "gpt-4o", 4000, 300, false).unwrap();
        record_in_month(&d, "2026-11", "identify", "gpt-4o", 1000, 100, false).unwrap();
        record_in_month(&d, "2026-11", "photo_embedding", "text-embedding-3-small", 0, 0, true).unwrap();
        record_in_month(&d, "2026-12", "identify", "gpt-4o", 10, 1, false).unwrap();
        let v = read(&d);
        let e = &v["months"]["2026-11"]["identify|gpt-4o"];
        assert_eq!(e["calls"], 2);
        assert_eq!(e["input_tokens"], 5000);
        assert_eq!(e["output_tokens"], 400);
        assert_eq!(v["months"]["2026-11"]["photo_embedding|text-embedding-3-small"]["reused"], 1);
        assert_eq!(v["months"]["2026-11"]["photo_embedding|text-embedding-3-small"]["calls"], 0);
        assert_eq!(v["months"]["2026-12"]["identify|gpt-4o"]["calls"], 1);
        // a hundred more calls do not add entries — the file stays small
        let before = std::fs::metadata(d.join(FILE_NAME)).unwrap().len();
        for _ in 0..100 { record_in_month(&d, "2026-11", "identify", "gpt-4o", 1, 1, false).unwrap(); }
        let after = std::fs::metadata(d.join(FILE_NAME)).unwrap().len();
        assert!(after <= before + 8, "file must not grow per call ({before} -> {after})");
        assert!(!d.join(format!("{FILE_NAME}.tmp")).exists());
    }

    #[test]
    fn refuses_free_text_labels_and_survives_a_broken_file() {
        let d = tmpdir("bad");
        assert!(record_in_month(&d, "2026-11", "identify product with a long sentence", "gpt-4o", 1, 1, false).is_err());
        assert!(record_in_month(&d, "2026-11", "x", "../etc", 1, 1, false).is_err());
        std::fs::write(d.join(FILE_NAME), b"{not json").unwrap();
        assert_eq!(read(&d)["months"].as_object().unwrap().len(), 0);
        record_in_month(&d, "2026-11", "identify", "gpt-4o", 5, 6, false).unwrap();
        assert_eq!(read(&d)["months"]["2026-11"]["identify|gpt-4o"]["calls"], 1);
    }

    #[test]
    fn reads_tokens_from_a_response() {
        let b = json!({ "usage": { "prompt_tokens": 1234, "completion_tokens": 56 } });
        assert_eq!(tokens_of(&b), (1234, 56));
        assert_eq!(tokens_of(&json!({})), (0, 0));
    }
}
