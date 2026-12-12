//! Key-level patching for structured agent-native JSON and TOML config files.
//!
//! Files like `~/.claude.json`, `~/.claude/settings.json`, `~/.codex/config.toml`, and
//! `settings.toml` mix MCP/agent settings with auth state, project history, and host-specific
//! settings. We extract only the declared portable keys and patch them in place so unrelated
//! remote keys are never clobbered.

use crate::adapters::EXCLUDED_WORKSPACE_SETTINGS_PREFIXES;
use ide_core::{IdeError, IdeResult};
use serde_json::{Map as JsonMap, Value as JsonValue};

/// Extracts a dotted-key slice from a JSON document (e.g. `["mcpServers"]` or `["hooks"]`).
pub fn extract_json_keys(text: &str, keys: &[&str]) -> IdeResult<JsonValue> {
    let parsed: JsonValue =
        serde_json::from_str(text).map_err(|e| IdeError::invalid(format!("invalid JSON config: {e}")))?;
    let Some(root) = parsed.as_object() else {
        return Ok(JsonValue::Object(JsonMap::new()));
    };
    let mut out = JsonMap::new();
    for key_path in keys {
        if let Some(val) = get_json_dotted(root, key_path) {
            set_json_dotted(&mut out, key_path, val.clone());
        }
    }
    Ok(JsonValue::Object(out))
}

/// Applies key-level patches from `patch` onto `existing_text` (or `{}` if absent),
/// strictly preserving every key outside `allowed_keys` and merging nested objects at key level.
pub fn patch_json_keys(
    existing_text: Option<&str>,
    patch: &JsonValue,
    allowed_keys: &[&str],
) -> IdeResult<(String, Vec<String>)> {
    let mut target: JsonMap<String, JsonValue> = match existing_text {
        Some(t) if !t.trim().is_empty() => serde_json::from_str::<JsonValue>(t)
            .map_err(|e| IdeError::invalid(format!("existing JSON config is invalid: {e}")))?
            .as_object()
            .cloned()
            .ok_or_else(|| IdeError::invalid("existing JSON config root must be an object"))?,
        _ => JsonMap::new(),
    };

    let patch_obj = patch.as_object().ok_or_else(|| IdeError::invalid("JSON patch payload must be an object"))?;
    let mut summary = Vec::new();

    for key_path in allowed_keys {
        let Some(patch_val) = get_json_dotted(patch_obj, key_path) else {
            continue;
        };
        merge_json_at_dotted(&mut target, key_path, patch_val, &mut summary);
    }

    let mut rendered =
        serde_json::to_string_pretty(&JsonValue::Object(target)).map_err(|e| IdeError::internal(e.to_string()))?;
    rendered.push('\n');
    Ok((rendered, summary))
}

fn get_json_dotted<'a>(root: &'a JsonMap<String, JsonValue>, dotted: &str) -> Option<&'a JsonValue> {
    let mut parts = dotted.split('.');
    let first = parts.next()?;
    let mut cur = root.get(first)?;
    for part in parts {
        cur = cur.as_object()?.get(part)?;
    }
    Some(cur)
}

fn set_json_dotted(root: &mut JsonMap<String, JsonValue>, dotted: &str, value: JsonValue) {
    let parts: Vec<&str> = dotted.split('.').collect();
    if parts.is_empty() {
        return;
    }
    let mut cur = root;
    for part in &parts[..parts.len() - 1] {
        let entry = cur.entry((*part).to_owned()).or_insert_with(|| JsonValue::Object(JsonMap::new()));
        if !entry.is_object() {
            *entry = JsonValue::Object(JsonMap::new());
        }
        cur = entry.as_object_mut().expect("object inserted");
    }
    cur.insert(parts[parts.len() - 1].to_owned(), value);
}

fn merge_json_at_dotted(
    root: &mut JsonMap<String, JsonValue>,
    dotted: &str,
    patch_val: &JsonValue,
    summary: &mut Vec<String>,
) {
    let parts: Vec<&str> = dotted.split('.').collect();
    if parts.is_empty() {
        return;
    }
    let mut cur = root;
    for part in &parts[..parts.len() - 1] {
        let entry = cur.entry((*part).to_owned()).or_insert_with(|| JsonValue::Object(JsonMap::new()));
        if !entry.is_object() {
            *entry = JsonValue::Object(JsonMap::new());
        }
        cur = entry.as_object_mut().expect("object inserted");
    }
    let leaf = parts[parts.len() - 1];
    match (cur.get_mut(leaf), patch_val) {
        (Some(JsonValue::Object(existing_map)), JsonValue::Object(incoming_map)) => {
            // Preserve keys that exist only on the target (e.g. remote-only MCP servers).
            for (k, v) in incoming_map {
                let action = if existing_map.contains_key(k) { "update" } else { "add" };
                existing_map.insert(k.clone(), v.clone());
                summary.push(format!("{action} {dotted}.{k}"));
            }
        }
        _ => {
            let action = if cur.contains_key(leaf) { "update" } else { "set" };
            cur.insert(leaf.to_owned(), patch_val.clone());
            summary.push(format!("{action} {dotted}"));
        }
    }
}

/// Extracts portable dotted keys from a TOML document as a canonical JSON object (for hashing & patching).
pub fn extract_toml_keys(text: &str, keys: &[&str], strip_workspace_sdk: bool) -> IdeResult<JsonValue> {
    let parsed: toml::Value =
        toml::from_str(text).map_err(|e| IdeError::invalid(format!("invalid TOML config: {e}")))?;
    let json = serde_json::to_value(parsed).map_err(|e| IdeError::internal(e.to_string()))?;
    let Some(root) = json.as_object() else {
        return Ok(JsonValue::Object(JsonMap::new()));
    };
    let mut out = JsonMap::new();
    for key_path in keys {
        if strip_workspace_sdk && is_excluded_workspace_key(key_path) {
            continue;
        }
        if let Some(val) = get_json_dotted(root, key_path) {
            let cleaned = if strip_workspace_sdk { strip_excluded_subkeys(val, key_path) } else { val.clone() };
            set_json_dotted(&mut out, key_path, cleaned);
        }
    }
    Ok(JsonValue::Object(out))
}

fn is_excluded_workspace_key(key_path: &str) -> bool {
    EXCLUDED_WORKSPACE_SETTINGS_PREFIXES.iter().any(|prefix| key_path == *prefix || key_path.starts_with(prefix))
}

fn strip_excluded_subkeys(val: &JsonValue, prefix: &str) -> JsonValue {
    match val {
        JsonValue::Object(map) => {
            let mut next = JsonMap::new();
            for (k, v) in map {
                let child = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                if !is_excluded_workspace_key(&child) {
                    next.insert(k.clone(), strip_excluded_subkeys(v, &child));
                }
            }
            JsonValue::Object(next)
        }
        other => other.clone(),
    }
}

/// Applies key-level patches from a JSON object onto a TOML document using `toml_edit`,
/// preserving comments, formatting, and all unrelated keys on the target host.
pub fn patch_toml_keys(
    existing_text: Option<&str>,
    patch: &JsonValue,
    allowed_keys: &[&str],
) -> IdeResult<(String, Vec<String>)> {
    let mut doc: toml_edit::DocumentMut = match existing_text {
        Some(t) if !t.trim().is_empty() => t
            .parse::<toml_edit::DocumentMut>()
            .map_err(|e| IdeError::invalid(format!("existing TOML config is invalid: {e}")))?,
        _ => toml_edit::DocumentMut::new(),
    };

    let patch_obj = patch.as_object().ok_or_else(|| IdeError::invalid("TOML patch payload must be an object"))?;
    let mut summary = Vec::new();

    for key_path in allowed_keys {
        let Some(patch_val) = get_json_dotted(patch_obj, key_path) else {
            continue;
        };
        apply_toml_dotted(&mut doc, key_path, patch_val, &mut summary)?;
    }

    let mut rendered = doc.to_string();
    if !rendered.is_empty() && !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    Ok((rendered, summary))
}

fn apply_toml_dotted(
    doc: &mut toml_edit::DocumentMut,
    dotted: &str,
    patch_val: &JsonValue,
    summary: &mut Vec<String>,
) -> IdeResult<()> {
    let parts: Vec<&str> = dotted.split('.').collect();
    if parts.is_empty() {
        return Ok(());
    }
    let mut table = doc.as_table_mut();
    for part in &parts[..parts.len() - 1] {
        let entry = table.entry(part).or_insert_with(|| {
            let mut t = toml_edit::Table::new();
            t.set_implicit(true);
            toml_edit::Item::Table(t)
        });
        if !entry.is_table() {
            let mut t = toml_edit::Table::new();
            t.set_implicit(true);
            *entry = toml_edit::Item::Table(t);
        }
        table = entry.as_table_mut().expect("table inserted");
    }

    let leaf = parts[parts.len() - 1];
    match patch_val {
        JsonValue::Object(incoming) => {
            let existing_item = table.entry(leaf).or_insert_with(|| toml_edit::Item::Table(toml_edit::Table::new()));
            if !existing_item.is_table() {
                *existing_item = toml_edit::Item::Table(toml_edit::Table::new());
            }
            let leaf_table = existing_item.as_table_mut().expect("leaf table");
            for (k, v) in incoming {
                let existed = leaf_table.contains_key(k);
                if let Some(item) = json_to_toml_item(v)? {
                    leaf_table.insert(k, item);
                    summary.push(format!("{} {dotted}.{k}", if existed { "update" } else { "add" }));
                }
            }
        }
        scalar => {
            let existed = table.contains_key(leaf);
            if let Some(item) = json_to_toml_item(scalar)? {
                table.insert(leaf, item);
                summary.push(format!("{} {dotted}", if existed { "update" } else { "set" }));
            }
        }
    }
    Ok(())
}

fn json_to_toml_item(value: &JsonValue) -> IdeResult<Option<toml_edit::Item>> {
    match value {
        JsonValue::Null => Ok(None),
        JsonValue::Bool(b) => Ok(Some(toml_edit::value(*b))),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(Some(toml_edit::value(i)))
            } else if let Some(u) = n.as_u64() {
                let i = i64::try_from(u).map_err(|_| IdeError::invalid(format!("integer {u} out of TOML range")))?;
                Ok(Some(toml_edit::value(i)))
            } else if let Some(f) = n.as_f64() {
                Ok(Some(toml_edit::value(f)))
            } else {
                Err(IdeError::invalid("unsupported JSON number in TOML patch"))
            }
        }
        JsonValue::String(s) => Ok(Some(toml_edit::value(s.as_str()))),
        JsonValue::Array(arr) => {
            let mut toml_arr = toml_edit::Array::new();
            for item in arr {
                if let Some(v) = json_to_toml_value(item)? {
                    toml_arr.push(v);
                }
            }
            Ok(Some(toml_edit::Item::Value(toml_edit::Value::Array(toml_arr))))
        }
        JsonValue::Object(map) => {
            let mut t = toml_edit::Table::new();
            for (k, v) in map {
                if let Some(child) = json_to_toml_item(v)? {
                    t.insert(k, child);
                }
            }
            Ok(Some(toml_edit::Item::Table(t)))
        }
    }
}

fn json_to_toml_value(value: &JsonValue) -> IdeResult<Option<toml_edit::Value>> {
    match value {
        JsonValue::Null => Ok(None),
        JsonValue::Bool(b) => Ok(Some(toml_edit::Value::from(*b))),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(Some(toml_edit::Value::from(i)))
            } else if let Some(f) = n.as_f64() {
                Ok(Some(toml_edit::Value::from(f)))
            } else {
                Err(IdeError::invalid("unsupported JSON number in TOML array"))
            }
        }
        JsonValue::String(s) => Ok(Some(toml_edit::Value::from(s.as_str()))),
        JsonValue::Array(arr) => {
            let mut out = toml_edit::Array::new();
            for v in arr {
                if let Some(tv) = json_to_toml_value(v)? {
                    out.push(tv);
                }
            }
            Ok(Some(toml_edit::Value::Array(out)))
        }
        JsonValue::Object(map) => {
            let mut inline = toml_edit::InlineTable::new();
            for (k, v) in map {
                if let Some(tv) = json_to_toml_value(v)? {
                    inline.insert(k, tv);
                }
            }
            Ok(Some(toml_edit::Value::InlineTable(inline)))
        }
    }
}

/// Renders a canonical sorted JSON representation for deterministic `blake3` hashing.
pub fn canonical_json_string(value: &JsonValue) -> String {
    match value {
        JsonValue::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_default());
                out.push(':');
                out.push_str(&canonical_json_string(&map[*k]));
            }
            out.push('}');
            out
        }
        JsonValue::Array(arr) => {
            let mut out = String::from("[");
            for (i, v) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json_string(v));
            }
            out.push(']');
            out
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}
