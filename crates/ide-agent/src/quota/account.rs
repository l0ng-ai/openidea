//! Only first-party origins are eligible. Never follow redirects, expose a raw
//! response through IPC, or refresh/rewrite the CLI's login.
use super::{Environment, MAX_BODY, file, parse};
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Api {
    Kimi,
    KimiGlobal,
    Go,
    Cursor,
    MiniMax,
    MiniMaxCn,
    Zai,
    Zhipu,
    OpenRouter,
    TrustedRouter,
    Gemini,
    Grok,
    Synthetic,
    Umans,
    Codex,
    Claude,
}

impl Api {
    pub(super) fn service(base: &str) -> Option<Self> {
        let url = reqwest::Url::parse(base).ok()?;
        if url.scheme() != "https" || url.port().is_some() {
            return None;
        }
        Some(match url.host_str()? {
            "api.kimi.com" if url.path() == "/coding" || url.path().starts_with("/coding/") => Self::Kimi,
            "api.kimi.ai" if url.path() == "/coding" || url.path().starts_with("/coding/") => Self::KimiGlobal,
            "opencode.ai" if url.path() == "/zen/go" || url.path().starts_with("/zen/go/") => Self::Go,
            "api.minimax.io" => Self::MiniMax,
            "api.minimaxi.com" => Self::MiniMaxCn,
            "api.z.ai" => Self::Zai,
            "open.bigmodel.cn" => Self::Zhipu,
            "cli-chat-proxy.grok.com" => Self::Grok,
            "api.synthetic.new" => Self::Synthetic,
            "api.code.umans.ai" => Self::Umans,
            "openrouter.ai" => Self::OpenRouter,
            "api.trustedrouter.com" => Self::TrustedRouter,
            _ => return None,
        })
    }

    pub(super) async fn read(self, key: &str) -> Option<Value> {
        let client = client()?;
        let request = match self {
            Self::Kimi => client.get("https://api.kimi.com/coding/v1/usages"),
            Self::KimiGlobal => client.get("https://api.kimi.ai/coding/v1/usages"),
            Self::Go => client.get("https://opencode.ai/zen/go/v1/usage"),
            Self::Cursor => {
                post(&client, "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage", json!({}))
                    .header("connect-protocol-version", "1")
                    .header("x-cursor-client-type", "cli")
            }
            Self::MiniMax => client.get("https://api.minimax.io/v1/token_plan/remains"),
            Self::MiniMaxCn => client.get("https://api.minimaxi.com/v1/token_plan/remains"),
            Self::Zai => client.get("https://api.z.ai/api/monitor/usage/quota/limit"),
            Self::Zhipu => client.get("https://open.bigmodel.cn/api/monitor/usage/quota/limit"),
            Self::OpenRouter => client.get("https://openrouter.ai/api/v1/key"),
            Self::TrustedRouter => client.get("https://api.trustedrouter.com/v1/key"),
            Self::Grok => client
                .get("https://cli-chat-proxy.grok.com/v1/billing?format=credits")
                .header("X-XAI-Token-Auth", "xai-grok-cli"),
            Self::Synthetic => client.get("https://api.synthetic.new/v2/quotas"),
            Self::Umans => client.get("https://api.code.umans.ai/v1/usage"),
            Self::Claude => {
                client.get("https://api.anthropic.com/api/oauth/usage").header("anthropic-beta", "oauth-2025-04-20")
            }
            Self::Gemini | Self::Codex => return None,
        };
        let request = if matches!(self, Self::Zai | Self::Zhipu) {
            let mut auth = reqwest::header::HeaderValue::from_str(key).ok()?;
            auth.set_sensitive(true);
            request.header("authorization", auth)
        } else {
            request.bearer_auth(key)
        };
        parse::api(self, &fetch(request).await?)
    }
}

fn client() -> Option<Client> {
    ide_http::client::shared_without_redirects().ok()
}

fn post(client: &Client, url: &str, body: Value) -> RequestBuilder {
    client.post(url).header("content-type", "application/json").body(body.to_string())
}

async fn fetch(request: RequestBuilder) -> Option<Value> {
    let mut response = request.header("accept", "application/json").send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if (buf.len() + chunk.len()) as u64 > MAX_BODY {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).ok()
}

pub(super) async fn cursor(env: &Environment<'_>) -> Option<Value> {
    if env.get("CURSOR_API_ENDPOINT").is_some_and(|url| url.trim_end_matches('/') != "https://api2.cursor.sh") {
        return None;
    }
    let token = if let Some(token) = env.get("CURSOR_AUTH_TOKEN") {
        token
    } else if let Some(key) = env.get("CURSOR_API_KEY") {
        let exchange = post(&client()?, "https://api2.cursor.sh/auth/exchange_user_api_key", json!({}));
        fetch(exchange.bearer_auth(key)).await?["accessToken"].as_str()?.to_owned()
    } else {
        cursor_login(env).await?
    };
    if token.is_empty() || token.starts_with("cursor-safe-storage:") {
        return None;
    }
    Api::Cursor.read(&token).await
}

async fn cursor_login(env: &Environment<'_>) -> Option<String> {
    let store = env.get("AGENT_CLI_CREDENTIAL_STORE");
    if store.as_deref() == Some("memory") {
        return None;
    }
    let home = env.home()?;
    #[cfg(target_os = "macos")]
    let path = if store.as_deref() == Some("file") {
        home.join(".cursor/auth.json")
    } else {
        let mut command = tokio::process::Command::new("/usr/bin/security");
        command.args(["find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", "-w"]);
        return Some(String::from_utf8(super::output(command).await?).ok()?.trim().to_string());
    };
    #[cfg(windows)]
    let path =
        env.get("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Roaming")).join("Cursor/auth.json");
    #[cfg(not(any(windows, target_os = "macos")))]
    let path =
        env.get("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".config")).join("cursor/auth.json");
    Some(file(&path).await?["accessToken"].as_str()?.to_owned())
}

pub(super) async fn kimi(env: &Environment<'_>) -> Option<Value> {
    if let Some(key) = env.get("KIMI_TOKEN").or_else(|| env.get("KIMI_API_KEY")) {
        let api = match env.get("KIMI_BASE_URL") {
            None => Api::Kimi,
            Some(url) => Api::service(&url).filter(|a| matches!(a, Api::Kimi | Api::KimiGlobal))?,
        };
        return api.read(&key).await;
    }
    let (api, key) = kimi_login(env).await?;
    api.read(&key).await
}

async fn kimi_login(env: &Environment<'_>) -> Option<(Api, String)> {
    let home = env.home()?;
    let homes = match env.get("KIMI_CODE_HOME") {
        Some(p) => vec![PathBuf::from(p)],
        None => vec![home.join(".kimi-code"), home.join(".kimi")],
    };
    for root in homes {
        let mut best = None;
        // Kimi's second deployment uses a slot named after the deployment hash.
        for (name, api) in [("kimi-code", Api::Kimi), ("kimi-code-env-0e4f99c69cc27850", Api::KimiGlobal)] {
            let Some(auth) = file(&root.join(format!("credentials/{name}.json"))).await else { continue };
            let Some(key) = auth["access_token"].as_str().filter(|s| !s.is_empty()) else { continue };
            let expiry = auth["expires_at"].as_f64().unwrap_or(f64::INFINITY);
            if best.as_ref().is_none_or(|(time, _, _)| expiry > *time) {
                best = Some((expiry, api, key.to_owned()));
            }
        }
        if let Some((expiry, api, key)) = best {
            return (expiry * 1000.0 > crate::now_ms()).then_some((api, key));
        }
    }
    None
}

pub(super) async fn gemini(env: &Environment<'_>) -> Option<Value> {
    if ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "CODE_ASSIST_ENDPOINT"]
        .iter()
        .any(|k| env.get(k).is_some())
    {
        return None;
    }
    let home = env.get("GEMINI_CLI_HOME").map(PathBuf::from).unwrap_or(env.home()?).join(".gemini");
    if let Some(settings) = file(&home.join("settings.json")).await
        && settings
            .pointer("/security/auth/selectedType")
            .and_then(Value::as_str)
            .is_some_and(|s| s != "oauth-personal")
    {
        return None;
    }
    let auth = file(&home.join("oauth_creds.json")).await?;
    let key = auth["access_token"].as_str()?;
    if auth["expiry_date"].as_f64().is_some_and(|t| t <= crate::now_ms()) {
        return None;
    }
    let client = client()?;
    let project = if let Some(id) = env.get("GOOGLE_CLOUD_PROJECT").or_else(|| env.get("GOOGLE_CLOUD_PROJECT_ID")) {
        id
    } else {
        let metadata = json!({"ideType":"IDE_UNSPECIFIED","platform":"PLATFORM_UNSPECIFIED","pluginType":"GEMINI"});
        let request = post(
            &client,
            "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
            json!({"metadata":metadata}),
        );
        let data = fetch(request.bearer_auth(key)).await?;
        let project = &data["cloudaicompanionProject"];
        project.as_str().or_else(|| project["id"].as_str())?.to_owned()
    };
    let data = fetch(
        post(&client, "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota", json!({"project":project}))
            .bearer_auth(key),
    )
    .await?;
    parse::api(Api::Gemini, &data)
}

// The legacy ACP adapters do not expose the native account RPCs. Use only
// their existing OAuth session, never a user-supplied inference key.
pub(super) async fn codex(env: &Environment<'_>) -> Option<Value> {
    if ["OPENAI_BASE_URL", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_CHATGPT_BASE_URL"]
        .iter()
        .any(|k| env.get(k).is_some())
    {
        return None;
    }
    let root = env.get("CODEX_HOME").map(PathBuf::from).unwrap_or(env.home()?.join(".codex"));
    let auth = file(&root.join("auth.json")).await?;
    if auth["auth_mode"].as_str().is_some_and(|v| v != "chatgpt") {
        return None;
    }
    let tokens = &auth["tokens"];
    codex_usage(tokens["access_token"].as_str()?, tokens["account_id"].as_str()).await
}

async fn codex_usage(key: &str, account: Option<&str>) -> Option<Value> {
    let mut request = client()?.get("https://chatgpt.com/backend-api/wham/usage").bearer_auth(key);
    if let Some(id) = account {
        request = request.header("ChatGPT-Account-Id", id);
    }
    parse::api(Api::Codex, &fetch(request).await?)
}

pub(super) async fn claude(env: &Environment<'_>) -> Option<Value> {
    if [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
    ]
    .iter()
    .any(|k| env.get(k).is_some())
    {
        return None;
    }
    if let Some(token) = env.get("CLAUDE_CODE_OAUTH_TOKEN") {
        return Api::Claude.read(&token).await;
    }
    let root = env.get("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or(env.home()?.join(".claude"));
    let auth = file(&root.join(".credentials.json")).await?;
    let login = &auth["claudeAiOauth"];
    if login["expiresAt"].as_f64().is_some_and(|v| v <= crate::now_ms()) {
        return None;
    }
    Api::Claude.read(login["accessToken"].as_str()?).await
}

pub(super) async fn opencode(env: &Environment<'_>, model: Option<&str>) -> Option<Value> {
    if env.get("OPENCODE_SERVER_URL").is_some() {
        return None;
    }
    let provider = model?.split_once('/')?.0;
    let (api, var) = match provider {
        "opencode-go" => (Api::Go, "OPENCODE_API_KEY"),
        "kimi-for-coding" => (Api::Kimi, "KIMI_API_KEY"),
        "minimax" => (Api::MiniMax, "MINIMAX_API_KEY"),
        "minimax-cn" => (Api::MiniMaxCn, "MINIMAX_CN_API_KEY"),
        "zai" | "zai-coding-plan" => (Api::Zai, "ZAI_API_KEY"),
        "zhipuai-coding-plan" => (Api::Zhipu, "ZHIPU_API_KEY"),
        "openrouter" => (Api::OpenRouter, "OPENROUTER_API_KEY"),
        "trustedrouter" => (Api::TrustedRouter, "TRUSTEDROUTER_API_KEY"),
        "synthetic" => (Api::Synthetic, "SYNTHETIC_API_KEY"),
        "openai" | "anthropic" => {
            let auth = opencode_auth(env, provider).await?;
            if auth["type"] != "oauth" || auth["expires"].as_f64().is_some_and(|t| t <= crate::now_ms()) {
                return None;
            }
            let token = auth["access"].as_str()?;
            return if provider == "openai" {
                codex_usage(token, auth["accountId"].as_str()).await
            } else {
                Api::Claude.read(token).await
            };
        }
        _ => return None,
    };
    let auth = opencode_auth(env, provider).await?;
    let key = if auth.is_null() {
        env.get(var)?
    } else if auth["type"] == "api" {
        auth["key"].as_str()?.to_owned()
    } else {
        return None;
    };
    if key.is_empty() {
        return None;
    }
    api.read(&key).await
}

async fn opencode_auth(env: &Environment<'_>, provider: &str) -> Option<Value> {
    let root = env.get("XDG_DATA_HOME").map(PathBuf::from).unwrap_or(env.home()?.join(".local/share")).join("opencode");
    let auth = if let Some(content) = env.get("OPENCODE_AUTH_CONTENT") {
        serde_json::from_str(&content).ok()?
    } else {
        let db = env.get("OPENCODE_DB").unwrap_or_else(|| "opencode.db".into());
        if provider == "opencode-go"
            && db != ":memory:"
            && let Some(stored) = stored_go(&root.join(db)).await
        {
            return stored.map(|key| json!({"type":"api","key":key}));
        }
        file(&root.join("auth.json")).await.unwrap_or_default()
    };
    Some(auth[provider].clone())
}

// OpenCode 2 imports auth.json once. An incompatible active credential must
// suppress the legacy file rather than silently showing another login.
async fn stored_go(path: &Path) -> Option<Option<String>> {
    use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
    if !path.is_absolute() || !tokio::fs::metadata(path).await.ok()?.is_file() {
        return None;
    }
    let options =
        SqliteConnectOptions::new().filename(path).read_only(true).busy_timeout(std::time::Duration::from_millis(150));
    let mut db = SqliteConnection::connect_with(&options).await.ok()?;
    let raw: String = sqlx::query_scalar(
        "SELECT value FROM credential
         WHERE integration_id IN ('opencode-go','opencode') AND active IS NOT 0
         ORDER BY integration_id = 'opencode-go' DESC, active DESC, time_created DESC, id DESC LIMIT 1",
    )
    .fetch_optional(&mut db)
    .await
    .ok()??;
    let stored: Value = serde_json::from_str(&raw).unwrap_or_default();
    if stored["type"] != "key"
        || stored.pointer("/metadata/server").is_some_and(|s| {
            !s.is_null() && s.as_str().is_none_or(|url| url.trim_end_matches('/') != "https://opencode.ai/console")
        })
    {
        return Some(None);
    }
    Some(stored["key"].as_str().filter(|s| !s.is_empty()).map(str::to_owned))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn inline_opencode_auth_is_scoped_by_provider_and_overrides_the_file() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("opencode");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("auth.json"), r#"{"opencode-go":{"type":"api","key":"old"}}"#).unwrap();
        let vars = vec![
            ("HOME".into(), tmp.path().display().to_string()),
            ("XDG_DATA_HOME".into(), tmp.path().display().to_string()),
            ("OPENCODE_AUTH_CONTENT".into(), r#"{"openrouter":{"type":"api","key":"fixture"}}"#.into()),
        ];
        let env = Environment(&vars);
        assert!(opencode_auth(&env, "opencode-go").await.unwrap().is_null());
        assert_eq!(opencode_auth(&env, "openrouter").await.unwrap()["key"], "fixture");
    }

    #[tokio::test]
    async fn active_self_hosted_opencode_login_blocks_legacy_fallback() {
        use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("opencode.db");
        let mut db =
            SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&path).create_if_missing(true))
                .await
                .unwrap();
        sqlx::query(
            "CREATE TABLE credential (integration_id TEXT,active INTEGER,time_created INTEGER,id INTEGER,value TEXT)",
        )
        .execute(&mut db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO credential VALUES ('opencode-go',1,0,0,?)")
            .bind(r#"{"type":"key","key":"old","metadata":{"server":"https://proxy.test"}}"#)
            .execute(&mut db)
            .await
            .unwrap();
        assert_eq!(stored_go(&path).await, Some(None));
        sqlx::query("UPDATE credential SET value=?")
            .bind(r#"{"type":"key","key":"test"}"#)
            .execute(&mut db)
            .await
            .unwrap();
        assert_eq!(stored_go(&path).await, Some(Some("test".into())));
    }
}
