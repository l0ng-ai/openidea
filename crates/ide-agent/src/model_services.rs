//! Host-wide model services for built-in agent CLIs. Only the launch copy of a
//! provider gets credentials. The editor receives a redacted, versioned snapshot.
use crate::{AgentManager, AgentSource, EnvSecrets, provider::ProviderSpec};
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::{collections::HashSet, time::Duration};

const STORE: &str = "model-services/v1";
static EDIT: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentModelProtocol {
    Responses,
    ChatCompletions,
    Anthropic,
    AnthropicBearer,
    Gemini,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelService {
    pub id: String,
    pub name: String,
    pub protocol: AgentModelProtocol,
    pub base_url: String,
    pub model: String,
    pub agents: Vec<String>,
    /// Null keeps the saved key for the same endpoint. Empty clears it.
    pub api_key: Option<String>,
    pub has_key: bool,
}

impl std::fmt::Debug for AgentModelService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentModelService").field("id", &self.id).finish_non_exhaustive()
    }
}

#[derive(Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelServices {
    pub revision: String,
    pub services: Vec<AgentModelService>,
}

fn read(store: &dyn EnvSecrets) -> IdeResult<AgentModelServices> {
    match store.get(STORE) {
        Some(text) => serde_json::from_str(&text).map_err(|_| IdeError::invalid("Cannot read model services")),
        None => Ok(AgentModelServices::default()),
    }
}

impl AgentModelServices {
    fn redacted(mut self) -> Self {
        for item in &mut self.services {
            item.api_key = None;
        }
        self
    }

    pub(crate) fn write(&mut self, store: &dyn EnvSecrets) -> IdeResult<()> {
        self.revision = uuid::Uuid::new_v4().to_string();
        store.set(STORE, &serde_json::to_string(self).map_err(|_| IdeError::invalid("Invalid model services"))?)
    }

    fn resolve(&self, item: &mut AgentModelService) -> IdeResult<()> {
        item.validate_url()?;
        if item.api_key.is_none()
            && let Some(previous) = self.services.iter().find(|s| s.id == item.id && s.has_key)
        {
            if previous.base_url != item.base_url || previous.protocol != item.protocol {
                return Err(IdeError::invalid("Enter a new API key for the changed endpoint"));
            }
            item.api_key.clone_from(&previous.api_key);
        }
        let key = item.api_key.as_deref().unwrap_or_default();
        if key.chars().any(char::is_control) {
            return Err(IdeError::invalid("Invalid API key"));
        }
        item.has_key = !key.is_empty();
        Ok(())
    }
}

pub(crate) fn attach(store: &dyn EnvSecrets, specs: &mut [ProviderSpec]) {
    let Ok(settings) = read(store) else { return };
    for service in settings.services {
        for spec in &mut *specs {
            if service.agents.contains(&spec.id) && service.supports(spec) {
                spec.service = Some(service.clone());
            }
        }
    }
}

pub(crate) fn detach(store: &dyn EnvSecrets, id: &str) -> IdeResult<()> {
    let _guard = EDIT.lock();
    let mut settings = read(store)?;
    if settings.services.iter().any(|s| s.agents.iter().any(|a| a == id)) {
        for service in &mut settings.services {
            service.agents.retain(|a| a != id);
        }
        settings.write(store)?;
    }
    Ok(())
}

impl AgentManager {
    fn service_store(&self) -> IdeResult<&dyn EnvSecrets> {
        self.shared.env_secrets().ok_or_else(|| IdeError::unavailable("No agent credential store"))
    }

    pub fn model_services(&self) -> IdeResult<AgentModelServices> {
        Ok(read(self.service_store()?)?.redacted())
    }

    pub fn resolve_model_service(&self, mut service: AgentModelService) -> IdeResult<AgentModelService> {
        read(self.service_store()?)?.resolve(&mut service)?;
        Ok(service)
    }

    pub fn set_model_services(&self, mut settings: AgentModelServices) -> IdeResult<AgentModelServices> {
        let store = self.service_store()?;
        let _guard = EDIT.lock();
        let previous = read(store)?;
        if previous.revision != settings.revision {
            return Err(IdeError::invalid("Model services changed. Reopen Settings and try again."));
        }
        let specs = self.shared.paths.provider_specs();
        let mut ids = HashSet::new();
        let mut assigned = HashSet::new();
        for service in &mut settings.services {
            previous.resolve(service)?;
            if service.id.is_empty()
                || !ids.insert(service.id.clone())
                || service.name.trim().is_empty()
                || service.model.trim().is_empty()
                || service.model.chars().any(char::is_control)
                || service.model.contains(['{', '}'])
            {
                return Err(IdeError::invalid("Invalid model service"));
            }
            for agent in &service.agents {
                if !assigned.insert(agent.clone()) || !specs.iter().any(|s| s.id == *agent && service.supports(s)) {
                    return Err(IdeError::invalid("Incompatible model service assignment"));
                }
            }
        }
        settings.write(store)?;
        self.shared.replace_providers(self.shared.paths.provider_specs());
        for id in assigned.iter().chain(previous.services.iter().flat_map(|s| &s.agents)) {
            self.shared.paths.catalogs.evict_if_idle(&self.shared, id);
        }
        Ok(settings.redacted())
    }
}

impl AgentModelService {
    fn supports(&self, spec: &ProviderSpec) -> bool {
        use AgentModelProtocol::*;
        (spec.source == AgentSource::Builtin || spec.base.is_some())
            && matches!(
                (spec.base_id(), self.protocol),
                ("codex", Responses)
                    | ("claude", Anthropic | AnthropicBearer)
                    | ("gemini", Gemini)
                    | ("qwen", ChatCompletions)
                    | ("opencode", ChatCompletions | Anthropic | Responses)
            )
    }

    fn validate_url(&self) -> IdeResult<()> {
        let invalid =
            || IdeError::invalid("Use an HTTPS base URL or local HTTP without credentials, query or fragment");
        let url = reqwest::Url::parse(&self.base_url).map_err(|_| invalid())?;
        if !self.base_url.starts_with("https://") && !self.base_url.starts_with("http://")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || self.base_url.contains(['{', '}', '\\'])
            || self.base_url.chars().any(char::is_whitespace)
            || !(url.scheme() == "https"
                || (url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub(crate) fn configure(&self, spec: &mut ProviderSpec) -> IdeResult<()> {
        use AgentModelProtocol::*;
        let key = self.api_key.as_deref().unwrap_or_default();
        let url = self.base_url.trim_end_matches('/');
        let model = &self.model;
        let agent = spec.base_id().to_owned();
        let mut put = |name: &str, value: &str| {
            spec.env.retain(|(k, _)| !k.eq_ignore_ascii_case(name));
            spec.env.push((name.into(), value.into()));
        };
        match agent.as_str() {
            "claude" => {
                put("ANTHROPIC_BASE_URL", url);
                put("ANTHROPIC_MODEL", model);
                put("ANTHROPIC_API_KEY", if self.protocol == Anthropic { key } else { "" });
                put("ANTHROPIC_AUTH_TOKEN", if self.protocol == AnthropicBearer { key } else { "" });
                put("CLAUDE_CODE_OAUTH_TOKEN", "");
            }
            "codex" => {
                let mut provider = toml::Table::new();
                provider.insert("name".into(), "OpenIDEA".into());
                provider.insert("base_url".into(), url.into());
                provider.insert("wire_api".into(), "responses".into());
                if !key.is_empty() {
                    provider.insert("env_key".into(), "OPENIDEA_CODEX_API_KEY".into());
                    put("OPENIDEA_CODEX_API_KEY", key);
                }
                for option in [
                    "model_provider=\"openidea\"".to_owned(),
                    format!("model_providers.openidea={}", toml::Value::Table(provider)),
                    format!("model={}", toml::Value::String(model.clone())),
                ] {
                    spec.args.extend(["-c".into(), option]);
                }
            }
            "gemini" => {
                put("GOOGLE_GEMINI_BASE_URL", url);
                put("GEMINI_MODEL", model);
                put("GEMINI_API_KEY", key);
            }
            "qwen" => {
                put("OPENAI_BASE_URL", url);
                put("OPENAI_MODEL", model);
                put("OPENAI_API_KEY", key);
            }
            "opencode" => {
                let (npm, endpoint) = match self.protocol {
                    Anthropic => ("@ai-sdk/anthropic", format!("{url}/v1")),
                    Responses => ("@ai-sdk/openai", url.to_owned()),
                    _ => ("@ai-sdk/openai-compatible", url.to_owned()),
                };
                let config = json!({
                    "model": format!("openidea/{model}"),
                    "provider": {"openidea": {
                        "npm": npm, "name": "OpenIDEA",
                        "options": {"baseURL": endpoint, "apiKey": "{env:OPENIDEA_OPENCODE_API_KEY}"},
                        "models": {(model): {"name": model}}
                    }}
                });
                put("OPENIDEA_OPENCODE_API_KEY", key);
                put("OPENCODE_CONFIG_CONTENT", &config.to_string());
            }
            _ => return Err(IdeError::invalid("Unsupported model service")),
        }
        Ok(())
    }

    pub async fn list_models(&self) -> IdeResult<Vec<String>> {
        use AgentModelProtocol::*;
        self.validate_url()?;
        let path = match self.protocol {
            Anthropic | AnthropicBearer => "/v1/models",
            Gemini => "/v1beta/models",
            _ => "/models",
        };
        let failed = || IdeError::unavailable("Could not load the model list");
        let client = ide_http::client::shared_without_redirects()?;
        let mut request =
            client.get(format!("{}{path}", self.base_url.trim_end_matches('/'))).timeout(Duration::from_secs(12));
        if matches!(self.protocol, Anthropic | AnthropicBearer) {
            request = request.header("anthropic-version", "2023-06-01");
        }
        if let Some(key) = self.api_key.as_deref().filter(|s| !s.is_empty()) {
            request = match self.protocol {
                Anthropic => request.header("x-api-key", key),
                Gemini => request.header("x-goog-api-key", key),
                _ => request.bearer_auth(key),
            };
        }
        let mut response = request.send().await.map_err(|_| failed())?;
        if !response.status().is_success() {
            return Err(IdeError::unavailable(format!("Model list: HTTP {}", response.status().as_u16())));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
            if body.len() + chunk.len() > 4 * 1024 * 1024 {
                return Err(failed());
            }
            body.extend_from_slice(&chunk);
        }
        let result: Value = serde_json::from_slice(&body).map_err(|_| failed())?;
        let (list, field) = if self.protocol == Gemini { ("models", "name") } else { ("data", "id") };
        let mut models: Vec<_> = result[list]
            .as_array()
            .ok_or_else(failed)?
            .iter()
            .filter_map(|m| m[field].as_str())
            .map(|s| s.strip_prefix("models/").unwrap_or(s).to_owned())
            .collect();
        models.sort();
        models.dedup();
        Ok(models)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AgentModelProtocol::*;

    fn example(protocol: AgentModelProtocol) -> AgentModelService {
        AgentModelService {
            id: "a".into(),
            protocol,
            name: "Test".into(),
            base_url: "https://example.org/v1".into(),
            api_key: Some("test-key".into()),
            has_key: true,
            model: "custom/model".into(),
            agents: vec![],
        }
    }

    #[test]
    fn a_saved_key_is_not_returned_or_reused_at_another_endpoint() {
        let saved = AgentModelServices { services: vec![example(Responses)], ..Default::default() };
        let mut draft = AgentModelServices { services: saved.services.clone(), ..Default::default() }.redacted();
        assert!(!serde_json::to_string(&draft).unwrap().contains("test-key"));
        let service = &mut draft.services[0];
        service.base_url = "https://other.example".into();
        assert!(saved.resolve(service).is_err());
        service.base_url = "https://example.org/v1".into();
        service.model = "new".into();
        saved.resolve(service).unwrap();
        assert_eq!(service.api_key.as_deref(), Some("test-key"));
        service.api_key = Some(String::new());
        saved.resolve(service).unwrap();
        assert!(!service.has_key);
        for url in [
            "http://external.example",
            "https://user:key@example.org",
            "https://example.org/#key",
            "file:///tmp",
            "https://example.org?key=value",
        ] {
            service.base_url = url.into();
            assert!(saved.resolve(service).is_err());
        }
    }

    #[test]
    fn launch_overrides_are_scoped_to_compatible_agents_and_copies() {
        for (agent, protocol, auth, model) in [
            ("claude", Anthropic, "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"),
            ("claude", AnthropicBearer, "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL"),
            ("qwen", ChatCompletions, "OPENAI_API_KEY", "OPENAI_MODEL"),
            ("gemini", Gemini, "GEMINI_API_KEY", "GEMINI_MODEL"),
        ] {
            let mut spec = crate::provider::builtin_spec(agent).unwrap();
            spec.base = Some(agent.into());
            spec.id = "copy".into();
            spec.env = vec![(auth.into(), "old".into()), ("EXTRA".into(), "keep".into())];
            let service = example(protocol);
            assert!(service.supports(&spec));
            assert!(!service.supports(&crate::provider::builtin_spec("codex").unwrap()));
            spec.service = Some(service);
            let launch = spec.clone().with_model_service().unwrap();
            assert_eq!(spec.env[0].1, "old");
            assert_eq!(launch.env.iter().filter(|(k, _)| k == auth).count(), 1);
            assert!(launch.env.contains(&(auth.into(), "test-key".into())));
            assert!(launch.env.contains(&(model.into(), "custom/model".into())));
            assert!(launch.env.contains(&("EXTRA".into(), "keep".into())));
        }
    }

    #[test]
    fn codex_receives_toml_overrides_and_only_a_key_reference_in_argv() {
        let mut spec = crate::provider::builtin_spec("codex").unwrap();
        let mut service = example(Responses);
        service.model = "a\"b".into();
        service.configure(&mut spec).unwrap();
        assert_eq!(spec.args[0], "app-server");
        assert!(!spec.args.join(" ").contains("test-key"));
        let text = spec.args.iter().skip(2).step_by(2).cloned().collect::<Vec<_>>().join("\n");
        let settings: toml::Table = toml::from_str(&text).unwrap();
        assert_eq!(settings["model"].as_str(), Some("a\"b"));
        let provider = &settings["model_providers"]["openidea"];
        assert_eq!(provider["wire_api"].as_str(), Some("responses"));
        assert!(spec.env.contains(&(provider["env_key"].as_str().unwrap().into(), "test-key".into())));
    }

    #[test]
    fn opencode_gets_a_namespaced_model_and_key_reference() {
        let mut spec = crate::provider::builtin_spec("opencode").unwrap();
        example(ChatCompletions).configure(&mut spec).unwrap();
        let config = &spec.env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1;
        assert!(!config.contains("test-key"));
        let value: Value = serde_json::from_str(config).unwrap();
        assert_eq!(value["model"], "openidea/custom/model");
        assert_eq!(value["provider"]["openidea"]["npm"], "@ai-sdk/openai-compatible");
    }

    #[tokio::test]
    async fn list_models_only_sends_a_catalog_request() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut item = example(Anthropic);
        item.base_url = format!("http://{}", listener.local_addr().unwrap());
        let mock = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let headers: Vec<_> =
                BufReader::new(&socket).lines().map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
            assert!(headers[0].starts_with("GET /v1/models "));
            assert!(headers.iter().any(|line| line.eq_ignore_ascii_case("x-api-key: test-key")));
            let body = r#"{"data":[{"id":"b"},{"id":"a"},{"id":"b"}]}"#;
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        });
        assert_eq!(item.list_models().await.unwrap(), ["a", "b"]);
        mock.join().unwrap();
    }
}
