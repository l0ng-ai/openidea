//! Rewrite staged copies only. Keep original formatting, numbers and arbitrary strings
//! byte-for-byte, including IDs local to a scene (fileId, _id, __id__).

use super::{config, is_meta};
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Deserializer, de};
use serde_json::{Value, value::RawValue};
use std::{
    collections::{HashMap, HashSet},
    fmt, fs,
    io::Read,
    path::Path,
};
use uuid::Uuid;

type Replacements = HashMap<Uuid, Uuid>;

pub(crate) fn regenerate(stage: &Path) -> IdeResult<()> {
    let mut paths = Vec::new();
    crate::cocos::assets::files(stage, &mut paths)?;
    let mut ids = Replacements::new();
    for path in paths.iter().filter(|path| is_meta(path)) {
        if !path.with_extension("").exists() {
            return Err(IdeError::invalid(format!("Orphan Cocos metadata: {}", path.display())));
        }
        let text = read_text(path)?;
        let meta: Value = parse(text.trim_start_matches('\u{feff}'), path)?;
        register(&meta, None, &mut ids, &mut HashSet::new(), path)?;
    }
    for path in paths {
        let meta = is_meta(&path);
        let ext = path.extension().unwrap_or_default().to_string_lossy();
        if !meta && !config().serialized_extensions.iter().any(|e| ext.eq_ignore_ascii_case(e)) {
            continue;
        }
        let text = read_text(&path)?;
        let root: &RawValue = parse(text.trim_start_matches('\u{feff}'), &path)?;
        if !root.get().starts_with(['{', '[']) {
            return Err(IdeError::invalid(format!("Unsupported Cocos serialization: {}", path.display())));
        }
        let mut writer = Writer { path: &path, text: &text, ids: &ids, output: String::new(), cursor: 0 };
        writer.visit(root, if meta { Scope::Record } else { Scope::Asset }, 0)?;
        if writer.cursor != 0 {
            writer.output.push_str(&text[writer.cursor..]);
            fs::write(&path, writer.output)?;
        }
    }
    Ok(())
}

fn read_text(path: &Path) -> IdeResult<String> {
    const LIMIT: u64 = 32 * 1024 * 1024;
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(IdeError::invalid(format!(
            "Cocos serialized asset exceeds the 32 MiB copy limit: {}",
            path.display()
        )));
    }
    String::from_utf8(bytes)
        .map_err(|_| IdeError::invalid(format!("Cannot rewrite binary Cocos asset: {}", path.display())))
}

fn parse<'a, T: Deserialize<'a>>(text: &'a str, path: &Path) -> IdeResult<T> {
    serde_json::from_str(text)
        .map_err(|error| IdeError::invalid(format!("Invalid Cocos JSON in {}: {error}", path.display())))
}

// Creator encodes groups of three hex digits as two Base64 digits after
// retaining either two (assets) or five (component class IDs) leading digits.
const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn compressed(hex: &str, prefix: usize) -> String {
    let mut result = hex[..prefix].to_owned();
    for i in (prefix..hex.len()).step_by(3) {
        let bits = usize::from_str_radix(&hex[i..i + 3], 16).expect("canonical UUID digits");
        result.push(ALPHABET[bits >> 6] as char);
        result.push(ALPHABET[bits & 63] as char);
    }
    result
}

fn identifier(raw: &str) -> Option<(Uuid, &str)> {
    let mut parts = raw.split('@');
    let base = parts.next()?;
    if !base.is_ascii()
        || parts
            .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
    {
        return None;
    }
    let prefix = match base.len() {
        22 => 2,
        23 => 5,
        32 | 36 => return Some((Uuid::try_parse(base).ok()?, base)),
        _ => return None,
    };
    let mut value = u128::from_str_radix(&base[..prefix], 16).ok()?;
    for b in base[prefix..].bytes() {
        value = (value << 6) | ALPHABET.iter().position(|c| *c == b)? as u128;
    }
    Some((Uuid::from_u128(value), base))
}

fn register(
    meta: &Value,
    parent: Option<Uuid>,
    ids: &mut Replacements,
    children: &mut HashSet<(Uuid, String)>,
    path: &Path,
) -> IdeResult<()> {
    let cfg = config();
    let invalid = || IdeError::invalid(format!("Invalid or ambiguous Cocos metadata UUID in {}", path.display()));
    let raw = meta[&cfg.metadata_id].as_str().ok_or_else(invalid)?;
    let (id, base) = identifier(raw).filter(|(id, _)| !id.is_nil()).ok_or_else(invalid)?;
    if raw != base {
        if parent != Some(id) || !children.insert((id, raw[base.len()..].to_owned())) {
            return Err(invalid());
        }
    } else if ids.insert(id, Uuid::new_v4()).is_some() {
        return Err(IdeError::invalid(format!("Duplicate Cocos UUID in the copied assets: {id}")));
    }
    if let Some(sub_assets) = meta.get(&cfg.sub_assets) {
        for child in sub_assets.as_object().ok_or_else(invalid)?.values() {
            register(child, Some(id), ids, children, path)?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Asset,
    Record,
    SubAssets,
    UserData,
}

struct Writer<'a> {
    path: &'a Path,
    text: &'a str,
    ids: &'a Replacements,
    output: String,
    cursor: usize,
}

impl Writer<'_> {
    fn visit(&mut self, value: &RawValue, scope: Scope, depth: usize) -> IdeResult<()> {
        if depth > 128 {
            return Err(IdeError::invalid(format!("Cocos JSON nesting limit exceeded in {}", self.path.display())));
        }
        let raw = value.get();
        if raw.starts_with('[') {
            let values: Vec<&RawValue> = parse(raw, self.path)?;
            for child in values {
                if depth == 0 && !child.get().starts_with('{') {
                    return Err(IdeError::invalid(format!(
                        "Unsupported compiled Cocos data in {}",
                        self.path.display()
                    )));
                }
                self.visit(child, scope, depth + 1)?;
            }
        } else if raw.starts_with('{') {
            let fields: Fields<'_> = parse(raw, self.path)?;
            let cfg = config();
            for (key, child) in fields.0 {
                let reference = scope != Scope::SubAssets
                    && (key == cfg.asset_field
                        || key == cfg.script_field
                        || (scope == Scope::Record && key == cfg.metadata_id)
                        || (scope != Scope::Asset && cfg.metadata_references.contains(&key)));
                if reference && child.get().starts_with('"') {
                    self.replace(child.get())?;
                    continue;
                }
                let next = match scope {
                    Scope::Asset => Scope::Asset,
                    Scope::Record if key == cfg.sub_assets => Scope::SubAssets,
                    Scope::SubAssets => Scope::Record,
                    _ => Scope::UserData,
                };
                self.visit(child, next, depth + 1)?;
            }
        }
        Ok(())
    }

    fn replace(&mut self, raw: &str) -> IdeResult<()> {
        let value: String = parse(raw, self.path)?;
        if let Some((id, base)) = identifier(&value)
            && let Some(new) = self.ids.get(&id)
        {
            let new = match base.len() {
                22 => compressed(&new.simple().to_string(), 2),
                23 => compressed(&new.simple().to_string(), 5),
                32 => new.simple().to_string(),
                _ => new.to_string(),
            };
            // RawValue borrows a complete token from the original input. Only
            // the token is replaced, preserving escaped strings around it.
            let start = raw.as_ptr() as usize - self.text.as_ptr() as usize;
            self.output.push_str(&self.text[self.cursor..start]);
            let token = serde_json::to_string(&format!("{new}{}", &value[base.len()..]))
                .map_err(|error| IdeError::internal(error.to_string()))?;
            self.output.push_str(&token);
            self.cursor = start + raw.len();
        }
        Ok(())
    }
}

// A map would silently discard duplicate fields and reorder the borrowed tokens.
struct Fields<'a>(Vec<(String, &'a RawValue)>);

impl<'de> Deserialize<'de> for Fields<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FieldsVisitor;
        impl<'de> de::Visitor<'de> for FieldsVisitor {
            type Value = Fields<'de>;
            fn expecting(&self, fmt: &mut fmt::Formatter<'_>) -> fmt::Result {
                fmt.write_str("a Cocos JSON object")
            }

            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = Vec::new();
                let mut keys = HashSet::new();
                while let Some((key, raw)) = map.next_entry::<String, &'de RawValue>()? {
                    if !keys.insert(key.clone()) {
                        return Err(de::Error::custom(format!("duplicate key {key}")));
                    }
                    fields.push((key, raw));
                }
                Ok(Fields(fields))
            }
        }
        deserializer.deserialize_map(FieldsVisitor)
    }
}
