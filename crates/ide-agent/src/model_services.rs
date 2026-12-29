//! Adapt a shared service to each supported CLI at launch time.
use crate::{AgentManager, AgentSource, EnvSecrets, provider::ProviderSpec};
use ide_ai::{AiCatalog, AiModel, AiProtocol, AiService, INLINE_PROMPT_CONSUMER, ResolvedModel};
use ide_core::{IdeError, IdeResult};
use serde_json::json;

pub(crate) fn attach(store: &dyn EnvSecrets, specs: &mut [ProviderSpec]) {
    let Ok(catalog) = AiCatalog::read(store) else { return };
    for spec in specs {
        spec.service = catalog
            .bindings
            .get(&format!("agent/{}", spec.id))
            .and_then(|sel| catalog.resolve(sel))
            .filter(|model| supports(model, spec));
    }
}

pub(crate) fn detach(store: &dyn EnvSecrets, id: &str) -> IdeResult<()> {
    AiCatalog::remove_binding(store, &format!("agent/{id}"))
}

impl AgentManager {
    fn service_store(&self) -> IdeResult<&dyn EnvSecrets> {
        self.shared.env_secrets().ok_or_else(|| IdeError::unavailable("No agent credential store"))
    }

    pub fn model_services(&self) -> IdeResult<AiCatalog> {
        Ok(AiCatalog::read(self.service_store()?)?.redacted())
    }

    pub fn resolve_model_service(&self, mut service: AiService) -> IdeResult<AiService> {
        AiCatalog::read(self.service_store()?)?.prepare(&mut service)?;
        Ok(service)
    }

    /// The saved service `id` with its key, and its enabled model; for requests the host makes itself.
    pub fn model_of_service(&self, id: &str, model: &str, protocol: AiProtocol) -> IdeResult<(AiService, AiModel)> {
        let catalog = AiCatalog::read(self.service_store()?)?;
        let service = catalog.services.into_iter().find(|s| s.id == id);
        service
            .and_then(|s| {
                let model = s.models.iter().find(|m| m.enabled && m.id == model && m.protocol == protocol)?.clone();
                Some((s, model))
            })
            .ok_or_else(|| IdeError::not_found("This model is no longer available. Choose another one in Settings."))
    }

    pub fn set_model_services(&self, settings: AiCatalog) -> IdeResult<AiCatalog> {
        let store = self.service_store()?;
        let specs = self.shared.paths.provider_specs();
        let saved = settings.save(store, |consumer, model| accepts_binding(consumer, model, &specs))?;
        self.shared.replace_providers(self.shared.paths.provider_specs());
        for spec in specs {
            if spec.service.is_some() || saved.bindings.contains_key(&format!("agent/{}", spec.id)) {
                self.shared.paths.catalogs.evict_if_idle(&self.shared, &spec.id);
            }
        }
        Ok(saved)
    }
}

/// Which bindings `AiCatalog::save` may keep: agents only with a protocol their
/// spec speaks, and inline prompting with any enabled model (it asks the model
/// directly, so no agent protocol applies).
fn accepts_binding(consumer: &str, model: &ResolvedModel, specs: &[ProviderSpec]) -> bool {
    consumer == INLINE_PROMPT_CONSUMER
        || consumer
            .strip_prefix("agent/")
            .is_some_and(|id| specs.iter().any(|spec| spec.id == id && supports(model, spec)))
}

fn supports(service: &ResolvedModel, spec: &ProviderSpec) -> bool {
    use AiProtocol::*;
    (spec.source == AgentSource::Builtin || spec.base.is_some())
        && service
            .overrides
            .keys()
            .all(|slot| spec.base_id() == "claude" && matches!(slot.as_str(), "opus" | "sonnet" | "haiku"))
        && matches!(
            (spec.base_id(), service.protocol),
            ("codex", Responses)
                | ("claude", Anthropic | AnthropicBearer)
                | ("gemini", Gemini)
                | ("qwen", ChatCompletions)
                | ("opencode", ChatCompletions | Anthropic | Responses)
        )
}
pub(crate) fn configure(service: &ResolvedModel, spec: &mut ProviderSpec) -> IdeResult<()> {
    use AiProtocol::*;
    let key = service.api_key.as_deref().unwrap_or_default();
    let url = service.base_url.trim_end_matches('/');
    let model = &service.model;
    let agent = spec.base_id().to_owned();
    let mut put = |name: &str, value: &str| {
        spec.env.retain(|(k, _)| !k.eq_ignore_ascii_case(name));
        spec.env.push((name.into(), value.into()));
    };
    match agent.as_str() {
        "claude" => {
            put("ANTHROPIC_BASE_URL", url);
            put("ANTHROPIC_MODEL", model);
            for (slot, value) in &service.overrides {
                put(&format!("ANTHROPIC_DEFAULT_{}_MODEL", slot.to_ascii_uppercase()), value);
            }
            put("ANTHROPIC_API_KEY", if service.protocol == Anthropic { key } else { "" });
            put("ANTHROPIC_AUTH_TOKEN", if service.protocol == AnthropicBearer { key } else { "" });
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
            let (npm, endpoint) = match service.protocol {
                Anthropic => ("@ai-sdk/anthropic", format!("{url}/v1")),
                Responses => ("@ai-sdk/openai", url.to_owned()),
                _ => ("@ai-sdk/openai-compatible", url.to_owned()),
            };
            // OpenCode lists models from this map, so offer every enabled sibling too.
            let listed = std::iter::once(model.as_str()).chain(service.siblings.iter().map(String::as_str));
            let models: serde_json::Map<String, serde_json::Value> =
                listed.map(|id| (id.to_owned(), json!({"name": id}))).collect();
            let config = json!({
                "model": format!("openidea/{model}"),
                "provider": {"openidea": {
                    "npm": npm, "name": "OpenIDEA",
                    "options": {"baseURL": endpoint, "apiKey": "{env:OPENIDEA_OPENCODE_API_KEY}"},
                    "models": models
                }}
            });
            put("OPENIDEA_OPENCODE_API_KEY", key);
            put("OPENCODE_CONFIG_CONTENT", &config.to_string());
        }
        _ => return Err(IdeError::invalid("Unsupported provider")),
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use AiProtocol::*;

    use serde_json::Value;
    fn example(protocol: AiProtocol) -> ResolvedModel {
        ResolvedModel {
            protocol,
            base_url: "https://example.org/v1".into(),
            api_key: Some("test-key".into()),
            model: "custom/model".into(),
            overrides: Default::default(),
            siblings: Vec::new(),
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
            assert!(supports(&service, &spec));
            assert!(!supports(&service, &crate::provider::builtin_spec("codex").unwrap()));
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
        configure(&service, &mut spec).unwrap();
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
        configure(&example(ChatCompletions), &mut spec).unwrap();
        let config = &spec.env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1;
        assert!(!config.contains("test-key"));
        let value: Value = serde_json::from_str(config).unwrap();
        assert_eq!(value["model"], "openidea/custom/model");
        assert_eq!(value["provider"]["openidea"]["npm"], "@ai-sdk/openai-compatible");
    }

    #[test]
    fn opencode_lists_every_enabled_sibling_model() {
        let mut spec = crate::provider::builtin_spec("opencode").unwrap();
        let mut service = example(ChatCompletions);
        service.siblings = vec!["sibling-a".into(), "sibling-b".into()];
        configure(&service, &mut spec).unwrap();
        let config = &spec.env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").unwrap().1;
        let value: Value = serde_json::from_str(config).unwrap();
        let models = value["provider"]["openidea"]["models"].as_object().unwrap();
        assert_eq!(models.len(), 3);
        for id in ["custom/model", "sibling-a", "sibling-b"] {
            assert_eq!(models[id]["name"], id);
        }
        // The bound model stays the default; siblings are only offered for switching.
        assert_eq!(value["model"], "openidea/custom/model");
    }

    #[test]
    fn inline_prompting_accepts_any_enabled_model_without_an_agent_spec() {
        for protocol in [Responses, ChatCompletions, Anthropic, AnthropicBearer, Gemini] {
            assert!(accepts_binding(INLINE_PROMPT_CONSUMER, &example(protocol), &[]));
        }
        assert!(!accepts_binding("agent/unknown", &example(ChatCompletions), &[]));
        assert!(!accepts_binding("other", &example(ChatCompletions), &[]));
    }
}
