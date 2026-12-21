//! SCAN cursors stay decimal strings across IPC, including 64-bit cursors.
#![allow(clippy::chunks_exact_to_as_chunks)]

use super::*;
use redis::cmd;
use std::fmt::Write;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RedisKey {
    pub text: String,
    pub hex: bool,
}

impl RedisKey {
    fn from_bytes(bytes: Vec<u8>) -> Self {
        match String::from_utf8(bytes) {
            Ok(text) if !text.contains('\0') => Self { text, hex: false },
            Ok(text) => Self { text: hex(text.as_bytes()), hex: true },
            Err(e) => Self { text: hex(e.as_bytes()), hex: true },
        }
    }

    fn bytes(&self) -> IdeResult<Vec<u8>> {
        if !self.hex {
            return Ok(self.text.as_bytes().to_vec());
        }
        if !self.text.len().is_multiple_of(2) || !self.text.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(IdeError::invalid("Invalid hexadecimal key"));
        }
        self.text
            .as_bytes()
            .chunks_exact(2)
            .map(|pair| {
                u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16)
                    .map_err(|_| IdeError::invalid("Invalid hexadecimal key"))
            })
            .collect()
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(text, "{b:02x}");
    }
    text
}

pub(super) fn display(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => format!("0x{}", hex(bytes)),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyInfo {
    pub key: RedisKey,
    pub kind: String,
    pub ttl_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanPage {
    pub cursor: String,
    pub keys: Vec<RedisKeyInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RedisEntry {
    pub field: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RedisValue {
    String { value: String, hex: bool, truncated: bool },
    Collection { datatype: String, items: Vec<RedisEntry>, total: u64, next: Option<String> },
    Unsupported { datatype: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RedisEdit {
    Create { value: String },
    Update { value: String, original: String },
    Delete,
    Rename { name: String },
    Expire { milliseconds: i64 },
    Persist,
}

fn cursor_number(s: &str) -> IdeResult<u64> {
    s.parse().map_err(|_| IdeError::invalid("Invalid Redis cursor"))
}

fn string_value(mut bytes: Vec<u8>) -> RedisValue {
    let truncated = bytes.len() > MAX_STRING_BYTES;
    bytes.truncate(MAX_STRING_BYTES);
    if truncated
        && let Err(e) = std::str::from_utf8(&bytes)
        && e.error_len().is_none()
    {
        bytes.truncate(e.valid_up_to());
    }
    match String::from_utf8(bytes) {
        Ok(value) if !value.contains('\0') => RedisValue::String { value, hex: false, truncated },
        Ok(value) => RedisValue::String { value: hex(value.as_bytes()), hex: true, truncated },
        Err(e) => RedisValue::String { value: hex(e.as_bytes()), hex: true, truncated },
    }
}

impl crate::DbManager {
    pub async fn redis_scan(
        &self,
        id: &str,
        cursor: &str,
        pattern: Option<&str>,
        count: u32,
        type_filter: Option<&str>,
        cancel: &CancellationToken,
    ) -> IdeResult<RedisScanPage> {
        let mut scan = cmd("SCAN");
        scan.arg(cursor_number(cursor)?).arg("COUNT").arg(count.clamp(1, MAX_PAGE));
        if let Some(pattern) = pattern.filter(|p| !p.is_empty()) {
            scan.arg("MATCH").arg(pattern);
        }
        // SCAN TYPE was added in Redis 6. Reuse the pipelined TYPE replies on all versions.
        let filter = type_filter.filter(|s| !s.is_empty());
        let connection = self.redis_connection(id, cancel).await?;
        let pool = connection.redis()?;
        let (next, raw): (u64, Vec<Vec<u8>>) = pool.execute(cancel, &scan).await?;
        let mut keys = Vec::with_capacity(raw.len());
        if !raw.is_empty() {
            let mut metadata = redis::pipe();
            for key in &raw {
                metadata.cmd("TYPE").arg(key).cmd("PTTL").arg(key);
            }
            let mut conn = pool.connection.clone();
            let replies: Vec<redis::Value> = pool.run(cancel, metadata.query_async(&mut conn)).await?;
            for (bytes, pair) in raw.into_iter().zip(replies.chunks_exact(2)) {
                let [redis::Value::SimpleString(kind), redis::Value::Int(ttl)] = pair else {
                    return Err(IdeError::new(ErrorKind::Protocol, "Invalid Redis key metadata"));
                };
                if kind != "none" && *ttl != -2 && filter.is_none_or(|f| kind.eq_ignore_ascii_case(f)) {
                    keys.push(RedisKeyInfo {
                        key: RedisKey::from_bytes(bytes),
                        kind: kind.clone(),
                        ttl_ms: (*ttl >= 0).then_some(*ttl),
                    });
                }
            }
        }
        Ok(RedisScanPage { cursor: next.to_string(), keys })
    }

    /// PTTL returns -1 for a persistent key and -2 for a missing key.
    pub async fn redis_ttl(&self, id: &str, key: &RedisKey, cancel: &CancellationToken) -> IdeResult<i64> {
        let connection = self.redis_connection(id, cancel).await?;
        connection.redis()?.execute(cancel, cmd("PTTL").arg(key.bytes()?)).await
    }

    pub async fn redis_value(
        &self,
        id: &str,
        key: &RedisKey,
        cursor: &str,
        count: Option<u32>,
        cancel: &CancellationToken,
    ) -> IdeResult<RedisValue> {
        let key = key.bytes()?;
        let connection = self.redis_connection(id, cancel).await?;
        let pool = connection.redis()?;
        let datatype: String = pool.execute(cancel, cmd("TYPE").arg(&key)).await?;
        let count = count.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
        let size = match datatype.as_str() {
            "none" => return Err(IdeError::not_found("Redis key no longer exists")),
            "string" => {
                let bytes = pool.execute(cancel, cmd("GETRANGE").arg(&key).arg(0).arg(MAX_STRING_BYTES)).await?;
                return Ok(string_value(bytes));
            }
            "hash" => "HLEN",
            "set" => "SCARD",
            "list" => "LLEN",
            "zset" => "ZCARD",
            "stream" => "XLEN",
            _ => return Ok(RedisValue::Unsupported { datatype }),
        };
        let total: u64 = pool.execute(cancel, cmd(size).arg(&key)).await?;
        let (items, next) = match datatype.as_str() {
            "set" | "hash" => {
                let mut scan = cmd(if datatype == "set" { "SSCAN" } else { "HSCAN" });
                scan.arg(&key).arg(cursor_number(cursor)?).arg("COUNT").arg(count);
                let (next, values): (u64, Vec<Vec<u8>>) = pool.execute(cancel, &scan).await?;
                let entries = if datatype == "set" {
                    values.iter().map(|v| RedisEntry { field: String::new(), value: display(v) }).collect()
                } else {
                    values
                        .chunks_exact(2)
                        .map(|p| RedisEntry { field: display(&p[0]), value: display(&p[1]) })
                        .collect()
                };
                (entries, (next != 0).then(|| next.to_string()))
            }
            "stream" => {
                // Use the first unseen ID as the next inclusive bound (also works on 6.0).
                type StreamRow = (String, Vec<Vec<u8>>);
                let mut rows: Vec<StreamRow> = pool
                    .execute(
                        cancel,
                        cmd("XRANGE")
                            .arg(&key)
                            .arg(if cursor == "0" { "-" } else { cursor })
                            .arg("+")
                            .arg("COUNT")
                            .arg(count + 1),
                    )
                    .await?;
                let next = if rows.len() > count as usize { rows.pop().map(|r| r.0) } else { None };
                let entries = rows
                    .into_iter()
                    .map(|(field, values)| RedisEntry {
                        field,
                        value: values
                            .chunks_exact(2)
                            .map(|p| format!("{} = {}", display(&p[0]), display(&p[1])))
                            .collect::<Vec<_>>()
                            .join("\n"),
                    })
                    .collect();
                (entries, next)
            }
            _ => {
                let start = cursor_number(cursor)?.min(total);
                let end = start.saturating_add(u64::from(count)).min(total);
                let entries = if start == end {
                    Vec::new()
                } else if datatype == "list" {
                    let rows: Vec<Vec<u8>> =
                        pool.execute(cancel, cmd("LRANGE").arg(&key).arg(start).arg(end - 1)).await?;
                    rows.iter()
                        .enumerate()
                        .map(|(i, v)| RedisEntry { field: (start + i as u64).to_string(), value: display(v) })
                        .collect()
                } else {
                    let rows: Vec<(Vec<u8>, f64)> =
                        pool.execute(cancel, cmd("ZRANGE").arg(&key).arg(start).arg(end - 1).arg("WITHSCORES")).await?;
                    rows.iter().map(|(v, score)| RedisEntry { field: score.to_string(), value: display(v) }).collect()
                };
                (entries, (end < total).then(|| end.to_string()))
            }
        };
        Ok(RedisValue::Collection { datatype, items, total, next })
    }

    pub async fn redis_edit(
        &self,
        id: &str,
        key: &RedisKey,
        edit: RedisEdit,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        let key = key.bytes()?;
        let connection = self.redis_connection(id, cancel).await?;
        let pool = connection.redis()?;
        pool.ensure_writable()?;
        let changed = match edit {
            RedisEdit::Create { value } => {
                let status: Option<String> = pool.execute(cancel, cmd("SET").arg(key).arg(value).arg("NX")).await?;
                status.is_some()
            }
            RedisEdit::Update { original, value } => {
                // Compare and replace atomically, preserving expiration and refusing a changed type.
                // Redis 5 has no SET KEEPTTL. SET PX replaces the value and TTL together.
                let script = r#"
                    if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
                    local ttl = redis.call('PTTL', KEYS[1])
                    if ttl == -1 then
                        redis.call('SET', KEYS[1], ARGV[2], 'XX')
                    elseif ttl > 0 then
                        redis.call('SET', KEYS[1], ARGV[2], 'XX', 'PX', ttl)
                    else
                        return 0
                    end
                    return 1
                "#;
                pool.execute::<bool>(cancel, cmd("EVAL").arg(script).arg(1).arg(key).arg(original).arg(value)).await?
            }
            RedisEdit::Rename { name } => pool.execute(cancel, cmd("RENAMENX").arg(key).arg(name)).await?,
            RedisEdit::Delete => pool.execute(cancel, cmd("DEL").arg(key)).await?,
            RedisEdit::Expire { milliseconds } => {
                if milliseconds <= 0 {
                    return Err(IdeError::invalid("Redis TTL must be positive"));
                }
                pool.execute(cancel, cmd("PEXPIRE").arg(key).arg(milliseconds)).await?
            }
            RedisEdit::Persist => pool.execute(cancel, cmd("PERSIST").arg(key)).await?,
        };
        if !changed {
            return Err(IdeError::invalid(
                "No change. Refresh the key and check for an existing destination or a concurrent edit.",
            ));
        }
        Ok(())
    }
}
