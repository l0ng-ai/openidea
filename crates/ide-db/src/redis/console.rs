//! A single data command per invocation. Multiplexed connections must not
//! enter a different database, transaction, subscription or authentication state.
use super::*;
use redis::Value;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RedisReply {
    Confirm,
    Output { text: String, truncated: bool, written: bool },
}

fn write_command(name: &str) -> IdeResult<bool> {
    match name {
        "PING" | "ECHO" | "TIME" | "INFO" | "DBSIZE" | "LASTSAVE" | "SCAN" | "TYPE" | "TTL" | "PTTL" | "EXISTS"
        | "RANDOMKEY" | "GET" | "MGET" | "GETRANGE" | "GETBIT" | "BITCOUNT" | "BITPOS" | "STRLEN" | "EXPIRETIME"
        | "PEXPIRETIME" | "HGET" | "HGETALL" | "HKEYS" | "HMGET" | "HEXISTS" | "HLEN" | "HSCAN" | "HSTRLEN"
        | "HVALS" | "HRANDFIELD" | "LRANGE" | "LLEN" | "LINDEX" | "LPOS" | "SCARD" | "SISMEMBER" | "SMISMEMBER"
        | "SSCAN" | "SMEMBERS" | "SDIFF" | "SINTER" | "SINTERCARD" | "SUNION" | "SRANDMEMBER" | "ZCARD" | "ZCOUNT"
        | "ZRANGE" | "ZREVRANGE" | "ZRANGEBYSCORE" | "ZREVRANGEBYSCORE" | "ZRANGEBYLEX" | "ZLEXCOUNT" | "ZRANK"
        | "ZREVRANK" | "ZSCAN" | "ZSCORE" | "ZMSCORE" | "ZRANDMEMBER" | "XRANGE" | "XREVRANGE" | "XLEN" | "XINFO"
        | "XPENDING" | "GEODIST" | "GEOHASH" | "GEOPOS" | "GEOSEARCH" | "OBJECT" | "JSON.GET" | "JSON.TYPE" => {
            Ok(false)
        }
        "SET" | "MSET" | "SETEX" | "PSETEX" | "SETNX" | "MSETNX" | "SETBIT" | "SETRANGE" | "GETEX" | "GETSET"
        | "GETDEL" | "INCR" | "INCRBY" | "INCRBYFLOAT" | "DECR" | "DECRBY" | "APPEND" | "DEL" | "UNLINK" | "RENAME"
        | "RENAMENX" | "EXPIRE" | "PEXPIRE" | "EXPIREAT" | "PEXPIREAT" | "PERSIST" | "COPY" | "MOVE" | "HSET"
        | "HSETNX" | "HMSET" | "HDEL" | "HINCRBY" | "HINCRBYFLOAT" | "LSET" | "LINSERT" | "LREM" | "LTRIM"
        | "LPUSH" | "LPUSHX" | "RPUSH" | "RPUSHX" | "LPOP" | "RPOP" | "LMOVE" | "RPOPLPUSH" | "SADD" | "SREM"
        | "SMOVE" | "SPOP" | "SDIFFSTORE" | "SUNIONSTORE" | "SINTERSTORE" | "ZADD" | "ZINCRBY" | "ZREM"
        | "ZREMRANGEBYLEX" | "ZREMRANGEBYRANK" | "ZREMRANGEBYSCORE" | "ZPOPMIN" | "ZPOPMAX" | "XADD" | "XDEL"
        | "XTRIM" | "XACK" | "XGROUP" | "GEOADD" | "PFADD" | "PFMERGE" | "JSON.SET" | "JSON.DEL" => Ok(true),
        _ => Err(IdeError::invalid("Unsupported Redis data command")),
    }
}

fn render(value: Value, text: &mut String) {
    if text.len() > MAX_STRING_BYTES {
        return;
    }
    match value {
        Value::Okay => text.push_str("OK"),
        Value::Nil => text.push_str("(nil)"),
        Value::SimpleString(v) | Value::VerbatimString { text: v, .. } => text.push_str(&v),
        Value::BulkString(v) => text.push_str(&display(&v[..v.len().min(MAX_STRING_BYTES + 1)])),
        Value::Int(v) => text.push_str(&v.to_string()),
        Value::Double(v) => text.push_str(&v.to_string()),
        Value::Boolean(v) => text.push_str(&v.to_string()),
        Value::Attribute { data, .. } => render(*data, text),
        Value::Array(items) | Value::Set(items) => {
            text.push('[');
            for (i, v) in items.into_iter().enumerate() {
                if text.len() > MAX_STRING_BYTES {
                    break;
                }
                if i > 0 {
                    text.push_str(", ");
                }
                render(v, text);
            }
            text.push(']');
        }
        Value::Map(items) => {
            text.push('{');
            for (i, (key, v)) in items.into_iter().enumerate() {
                if text.len() > MAX_STRING_BYTES {
                    break;
                }
                if i > 0 {
                    text.push_str(", ");
                }
                render(key, text);
                text.push_str(": ");
                render(v, text);
            }
            text.push('}');
        }
        other => text.push_str(&format!("{other:?}")),
    }
}

impl crate::DbManager {
    pub async fn redis_command(
        &self,
        id: &str,
        line: &str,
        confirmed: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<RedisReply> {
        let words = shell_words::split(line).map_err(|_| IdeError::invalid("Unclosed quote in Redis command"))?;
        let (name, args) = words.split_first().ok_or_else(|| IdeError::invalid("Empty Redis command"))?;
        let name = name.to_ascii_uppercase();
        let written = write_command(&name)?;
        let connection = self.redis_connection(id, cancel).await?;
        let pool = connection.redis()?;
        if written {
            pool.ensure_writable()?;
            if !confirmed {
                return Ok(RedisReply::Confirm);
            }
        }
        let reply = pool.execute(cancel, redis::cmd(&name).arg(args)).await?;
        let mut text = String::new();
        render(reply, &mut text);
        let truncated = text.len() > MAX_STRING_BYTES;
        text.truncate(text.floor_char_boundary(MAX_STRING_BYTES));
        Ok(RedisReply::Output { text, truncated, written })
    }
}
