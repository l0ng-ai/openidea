//! Host-wide model services. Consumers keep their own model choices. Only the
//! backend resolves credentials, and only for the saved endpoint.
mod client;
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashSet};
use std::net::{Ipv4Addr, Ipv6Addr};

const STORE: &str = "model-services/v1";

/// The `AiCatalog.bindings` key for the model used by AI inline prompting.
/// Unlike `agent/<id>` bindings it takes any enabled model of any protocol:
/// inline prompting asks the model directly, without an agent.
pub const INLINE_PROMPT_CONSUMER: &str = "inlinePrompt";
static EDIT: Mutex<()> = Mutex::new(());

pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, value: &str) -> IdeResult<()>;
    fn delete(&self, key: &str);
    fn keys(&self, prefix: &str) -> Vec<String>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AiProtocol {
    Responses,
    ChatCompletions,
    Anthropic,
    AnthropicBearer,
    Gemini,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiModel {
    pub id: String,
    pub protocol: AiProtocol,
    pub enabled: bool,
}

#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiService {
    pub id: String,
    pub name: String,
    pub preset: String,
    pub base_url: String,
    /// Protocol used for discovery and newly added models.
    pub protocol: AiProtocol,
    pub models: Vec<AiModel>,
    pub openai_path: String,
    pub anthropic_path: String,
    pub gemini_path: String,
    pub timeout_seconds: u32,
    /// Null preserves the stored key, an empty string clears it.
    pub api_key: Option<String>,
    pub has_key: bool,
}

#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiSelection {
    pub service_id: String,
    pub model: String,
    pub protocol: AiProtocol,
    /// Optional consumer-specific model slots on this service and protocol.
    pub overrides: BTreeMap<String, String>,
}

#[derive(Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiCatalog {
    pub revision: String,
    pub services: Vec<AiService>,
    pub bindings: BTreeMap<String, AiSelection>,
}

#[derive(Clone, PartialEq, Serialize)]
pub struct ResolvedModel {
    pub base_url: String,
    pub model: String,
    pub protocol: AiProtocol,
    pub api_key: Option<String>,
    pub overrides: BTreeMap<String, String>,
    /// The other enabled models of this service that speak the same protocol, so an agent
    /// that lists its models (OpenCode) can offer them all instead of only the bound one.
    pub siblings: Vec<String>,
}

impl std::fmt::Debug for ResolvedModel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedModel").field("protocol", &self.protocol).finish_non_exhaustive()
    }
}

impl AiService {
    /// The base address of `protocol`. The version segment that Anthropic and Gemini clients add
    /// themselves is dropped: a base URL entered for OpenAI (`…/v1`) would repeat it.
    pub fn endpoint(&self, protocol: AiProtocol) -> String {
        use AiProtocol::*;
        let path = match protocol {
            Anthropic | AnthropicBearer => &self.anthropic_path,
            Responses | ChatCompletions => &self.openai_path,
            Gemini => &self.gemini_path,
        }
        .trim_matches('/');
        let base = self.base_url.trim_end_matches('/');
        let url = if path.is_empty() { base.to_owned() } else { format!("{base}/{path}") };
        let version = match protocol {
            Anthropic | AnthropicBearer => "/v1",
            Gemini => "/v1beta",
            Responses | ChatCompletions => return url,
        };
        url.strip_suffix(version).map(|url| url.trim_end_matches('/').to_owned()).unwrap_or(url)
    }

    fn validate(&self) -> IdeResult<()> {
        let invalid =
            || IdeError::invalid("Use an HTTPS base URL or local/LAN HTTP without credentials, query or fragment");
        let url = reqwest::Url::parse(&self.base_url).map_err(|_| invalid())?;
        if !self.base_url.starts_with("https://") && !self.base_url.starts_with("http://")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || self.base_url.contains(['{', '}', '\\'])
            || self.base_url.chars().any(char::is_whitespace)
            || !(url.scheme() == "https" || (url.scheme() == "http" && url.host_str().is_some_and(is_local_http_host)))
        {
            return Err(invalid());
        }
        for path in [&self.openai_path, &self.anthropic_path, &self.gemini_path] {
            if path.split('/').any(|part| matches!(part, "." | ".."))
                || !path.bytes().all(|b| b.is_ascii_alphanumeric() || b"/_-.".contains(&b))
            {
                return Err(IdeError::invalid("Invalid API path"));
            }
        }
        if !(1..=120).contains(&self.timeout_seconds) {
            return Err(IdeError::invalid("Invalid provider timeout"));
        }
        Ok(())
    }

    fn enabled(&self, id: &str, protocol: AiProtocol) -> bool {
        self.models.iter().any(|m| m.enabled && m.id == id && m.protocol == protocol)
    }
}

fn is_local_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback() || ip.is_private() || (a == 100 && (64..=127).contains(&b))
}

fn is_local_ipv6(ip: Ipv6Addr) -> bool {
    ip.is_loopback() || ip.is_unique_local() || ip.to_ipv4_mapped().is_some_and(is_local_ipv4)
}

fn is_local_http_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return is_local_ipv4(ip);
    }
    if let Some(ip) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        return ip.parse::<Ipv6Addr>().is_ok_and(is_local_ipv6);
    }
    if host.is_empty() || host.starts_with('.') || host.contains("..") {
        return false;
    }
    if !host.contains('.') {
        return true;
    }
    let fqdn = host.strip_suffix('.').unwrap_or(&host);
    !fqdn.ends_with('.')
        && (fqdn == "localhost"
            || [".localhost", ".local", ".home.arpa", ".internal", ".lan", ".localdomain"]
                .iter()
                .any(|suffix| fqdn.ends_with(suffix)))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.trim() == id
        && !id.contains(['{', '}'])
        && !id.chars().any(char::is_control)
        && !matches!(id, "." | "..")
}

// The first release stored one model and a list of agents on each service.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyService {
    id: String,
    name: String,
    base_url: String,
    protocol: AiProtocol,
    model: String,
    agents: Vec<String>,
    api_key: Option<String>,
}

impl AiCatalog {
    pub fn read(store: &dyn SecretStore) -> IdeResult<Self> {
        let Some(text) = store.get(STORE) else { return Ok(Self::default()) };
        Self::decode(&text)
    }

    fn decode(text: &str) -> IdeResult<Self> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Stored {
            Current(AiCatalog),
            Legacy { revision: String, services: Vec<LegacyService> },
        }
        match serde_json::from_str(text).map_err(|_| IdeError::invalid("Cannot read provider settings"))? {
            Stored::Current(catalog) => Ok(catalog),
            Stored::Legacy { revision, services } => {
                let mut catalog = Self { revision, ..Default::default() };
                for LegacyService { id, name, base_url, protocol, model, agents, api_key } in services {
                    for agent in agents {
                        catalog.bindings.insert(
                            format!("agent/{agent}"),
                            AiSelection {
                                service_id: id.clone(),
                                model: model.clone(),
                                protocol,
                                overrides: BTreeMap::new(),
                            },
                        );
                    }
                    catalog.services.push(AiService {
                        id,
                        name,
                        base_url,
                        protocol,
                        models: vec![AiModel { id: model, enabled: true, protocol }],
                        preset: "custom".into(),
                        openai_path: String::new(),
                        anthropic_path: String::new(),
                        gemini_path: String::new(),
                        timeout_seconds: 12,
                        has_key: api_key.as_ref().is_some_and(|key| !key.is_empty()),
                        api_key,
                    });
                }
                Ok(catalog)
            }
        }
    }

    pub fn redacted(mut self) -> Self {
        for service in &mut self.services {
            service.api_key = None;
        }
        self
    }

    fn write(&mut self, store: &dyn SecretStore) -> IdeResult<()> {
        self.revision = uuid::Uuid::new_v4().to_string();
        store.set(STORE, &serde_json::to_string(self).map_err(|_| IdeError::invalid("Invalid provider settings"))?)
    }

    pub fn remove_binding(store: &dyn SecretStore, consumer: &str) -> IdeResult<()> {
        let _guard = EDIT.lock();
        let mut catalog = Self::read(store)?;
        if catalog.bindings.remove(consumer).is_some() {
            catalog.write(store)?;
        }
        Ok(())
    }

    pub fn prepare(&self, item: &mut AiService) -> IdeResult<()> {
        item.validate()?;
        if item.api_key.is_none()
            && let Some(old) = self.services.iter().find(|s| s.id == item.id && s.has_key)
        {
            if old.base_url != item.base_url
                || old.openai_path != item.openai_path
                || old.anthropic_path != item.anthropic_path
                || old.gemini_path != item.gemini_path
            {
                return Err(IdeError::invalid("Enter a new API key for the changed endpoint"));
            }
            item.api_key.clone_from(&old.api_key);
        }
        let key = item.api_key.as_deref().unwrap_or_default();
        if key.chars().any(char::is_control) {
            return Err(IdeError::invalid("Invalid API key"));
        }
        item.has_key = !key.is_empty();
        Ok(())
    }

    pub fn resolve(&self, selection: &AiSelection) -> Option<ResolvedModel> {
        let service = self.services.iter().find(|s| s.id == selection.service_id)?;
        let protocol = selection.protocol;
        if !service.enabled(&selection.model, protocol)
            || selection.overrides.values().any(|id| !service.enabled(id, protocol))
        {
            return None;
        }
        Some(ResolvedModel {
            base_url: service.endpoint(protocol),
            model: selection.model.clone(),
            protocol,
            api_key: service.api_key.clone(),
            overrides: selection.overrides.clone(),
            siblings: service
                .models
                .iter()
                .filter(|m| m.enabled && m.protocol == protocol && m.id != selection.model)
                .map(|m| m.id.clone())
                .collect(),
        })
    }

    pub fn save(mut self, store: &dyn SecretStore, accept: impl Fn(&str, &ResolvedModel) -> bool) -> IdeResult<Self> {
        let _guard = EDIT.lock();
        let previous = Self::read(store)?;
        if previous.revision != self.revision {
            return Err(IdeError::invalid("Provider settings changed. Reopen Settings and try again."));
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        for service in &mut self.services {
            previous.prepare(service)?;
            let mut models = HashSet::new();
            if !valid_id(&service.id)
                || !ids.insert(&service.id)
                || service.name.trim().is_empty()
                || !names.insert(service.name.trim().to_lowercase())
                || service.models.iter().any(|m| !valid_id(&m.id) || !models.insert((&m.id, m.protocol)))
            {
                return Err(IdeError::invalid("Invalid or duplicate provider or model"));
            }
        }
        for (consumer, selection) in &self.bindings {
            if !self.resolve(selection).is_some_and(|model| accept(consumer, &model)) {
                return Err(IdeError::invalid("Incompatible provider assignment"));
            }
        }
        self.write(store)?;
        Ok(self.redacted())
    }
}
