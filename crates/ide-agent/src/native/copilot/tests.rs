use super::models::{self, CONTEXT_TIER, EFFORT, MODEL, Mode, Settings, UserDefaults};
use super::translate::{
    self, EventTranslator, UsageSnapshot, context_usage_from_attribution, context_usage_from_context_info,
    context_usage_from_snapshot,
};
use super::{acp_args, acp_fallback_spec, attach, build_prompt_payload, headless_args};
use crate::config;
use crate::model::{AgentContextCategory, AgentContextUsage};
use crate::provider::Driver;
use ide_jsonrpc::{Framing, Handler, Peer, codes};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

fn sample_models_list() -> Value {
    json!({
        "models": [
            {
                "id": "gemini-4-carbon",
                "name": "Gemini 4 Carbon",
                "priceCategory": "versatile",
                "supportedReasoningEfforts": ["low", "medium", "high"],
                "defaultReasoningEffort": "medium",
                "capabilities": {
                    "supports": { "vision": true, "reasoningEffort": true },
                    "limits": {
                        "max_context_window_tokens": 1_000_000,
                        "max_prompt_tokens": 1_000_000,
                        "max_output_tokens": 64_000
                    }
                },
                "billing": {
                    "is_premium": true,
                    "multiplier": 1.0,
                    "token_prices": {
                        "batch_size": 1_000_000,
                        "preferred_tier": "default",
                        "default": {
                            "input_price": 100.0,
                            "output_price": 500.0,
                            "cache_read_price": 10.0,
                            "cache_write_price": 0.0,
                            "max_prompt_tokens": 200_000
                        },
                        "long_context": {
                            "input_price": 200.0,
                            "output_price": 1000.0,
                            "cache_read_price": 10.0,
                            "cache_write_price": 0.0,
                            "max_prompt_tokens": 1_000_000
                        }
                    }
                }
            },
            {
                "id": "gpt-5.6-sol",
                "name": "GPT-5.6 Sol",
                "priceCategory": "powerful",
                "supportedReasoningEfforts": ["none", "low", "medium", "high", "xhigh", "max"],
                "defaultReasoningEffort": "medium",
                "capabilities": {
                    "supports": { "vision": true },
                    "limits": {
                        "max_context_window_tokens": 1_000_000,
                        "max_prompt_tokens": 1_000_000
                    }
                },
                "billing": {
                    "multiplier": 2.0,
                    "token_prices": {
                        "batch_size": 1_000_000,
                        "default": {
                            "input_price": 250_000_000_000.0,
                            "output_price": 1_500_000_000_000.0,
                            "cache_read_price": 25_000_000_000.0,
                            "cache_write_price": 0.0,
                            "max_prompt_tokens": 200_000
                        },
                        "long_context": {
                            "input_price": 500_000_000_000.0,
                            "output_price": 3_000_000_000_000.0,
                            "cache_read_price": 50_000_000_000.0,
                            "cache_write_price": 0.0,
                            "max_prompt_tokens": 1_000_000
                        }
                    }
                }
            },
            {
                "id": "mai-experimental-internal",
                "name": "MAI Experimental",
                "priceCategory": "lightweight",
                "supportedReasoningEfforts": ["low", "medium"],
                "capabilities": {
                    "limits": {
                        "max_context_window_tokens": 131_072,
                        "max_prompt_tokens": 131_072
                    }
                },
                "billing": {
                    "multiplier": 0.33
                }
            }
        ]
    })
}

fn sample_price_units() -> Value {
    json!({
        "units": {
            "gemini-4-carbon": "ai_credits",
            "gpt-5.6-sol": "nano_aiu"
        }
    })
}

#[test]
fn main_loop_state_tracks_starts_and_terminal_events() {
    assert_eq!(super::main_loop_state("assistant.turn_start"), Some("running"));
    for event in ["assistant.idle", "session.idle", "session.error", "session.autopilot_stopped"] {
        assert_eq!(super::main_loop_state(event), Some("idle"));
    }
    assert_eq!(super::main_loop_state("assistant.message_delta"), None);
}

#[test]
fn resolves_copilot_home_from_agent_env_or_user_home() {
    // Absolute on every platform: `/home/test` has no drive on Windows.
    let home_dir = std::env::temp_dir().join("copilot-home-test");
    let home = home_dir.as_path();
    assert_eq!(
        super::config_dir(&[("COPILOT_HOME".into(), "/custom/copilot".into())], Some(home)).as_deref(),
        Some(std::path::Path::new("/custom/copilot"))
    );
    if std::env::var_os("COPILOT_HOME").is_none() {
        assert_eq!(super::config_dir(&[], Some(home)), Some(home.join(".copilot")));
        assert_eq!(
            super::config_dir(&[("COPILOT_HOME".into(), String::new())], Some(home)),
            Some(home.join(".copilot"))
        );
    }
    assert!(super::config_dir(&[("COPILOT_HOME".into(), String::new())], Some(home)).is_some_and(|d| d.is_absolute()));
    let user_home = crate::home_dir().unwrap();
    assert_eq!(
        super::config_dir(&[("COPILOT_HOME".into(), "~/.copilot-work".into())], Some(home)),
        Some(user_home.join(".copilot-work"))
    );
}

#[test]
fn parses_an_enabled_auto_only_catalog() {
    let list = json!({
        "models": [],
        "auto": {
            "defaultTier": "balance",
            "tiers": [
                {
                    "id": "balance",
                    "displayName": "Standard",
                    "type": "auto",
                    "fusionTier": "standard",
                    "status": { "enabled": true, "pickerVisible": true }
                },
                {
                    "id": "hydrafusion",
                    "displayName": "High",
                    "type": "fusion",
                    "fusionTier": "high",
                    "status": {
                        "enabled": false,
                        "pickerVisible": true,
                        "reason": "user_not_eligible"
                    }
                },
                {
                    "id": "fast",
                    "displayName": "Fast",
                    "type": "auto",
                    "status": { "enabled": true, "pickerVisible": false }
                }
            ],
            "providerId": "copilot"
        },
        "imageModels": []
    });

    let catalog = models::parse_catalog(&list, None);
    assert_eq!(catalog.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["auto"]);
    assert_eq!(Settings::new(&catalog, &UserDefaults::default()).model, "auto");

    let options =
        config::parse_options(&models::config_options(&catalog, &Settings::new(&catalog, &UserDefaults::default())));
    let model = options.iter().find(|option| option.id == MODEL).unwrap();
    assert_eq!(model.current.as_deref(), Some("auto"));
    assert_eq!(model.values.iter().map(|value| value.value.as_str()).collect::<Vec<_>>(), ["auto"]);
}

#[test]
fn rejects_an_auto_only_catalog_when_every_tier_is_disabled() {
    let list = json!({
        "models": [],
        "auto": {
            "defaultTier": "balance",
            "tiers": [
                {
                    "id": "balance",
                    "status": { "enabled": false, "pickerVisible": true }
                }
            ]
        }
    });

    assert!(models::parse_catalog(&list, None).is_empty());
}

#[test]
fn parses_tiered_context_windows_pricing_and_uses_copilots_own_defaults() {
    let catalog = models::parse_catalog(&sample_models_list(), Some(&sample_price_units()));
    assert_eq!(
        catalog.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["auto", "gemini-4-carbon", "gpt-5.6-sol", "mai-experimental-internal"]
    );

    let gemini = catalog.iter().find(|m| m.id == "gemini-4-carbon").unwrap();
    assert_eq!(gemini.default_effort(None), Some("medium"));
    assert_eq!(gemini.default_context_tier(None), Some("default"));
    assert_eq!(
        gemini.context_tiers.iter().map(|t| (t.id.as_str(), t.label.as_str(), t.tokens)).collect::<Vec<_>>(),
        [("default", "200K", 200_000), ("long_context", "1M", 1_000_000)]
    );
    let pricing = gemini.pricing.as_ref().unwrap();
    assert_eq!(pricing.cost_tier.as_deref(), Some("medium"));
    let long_p = &pricing.tiers["long_context"];
    assert_eq!(
        (long_p.input, long_p.output, long_p.cache_read, long_p.cache_write),
        (200.0, 1000.0, Some(10.0), Some(0.0))
    );
    let def_p = &pricing.tiers["default"];
    assert_eq!((def_p.input, def_p.output), (100.0, 500.0));

    // Nano-AIU conversion (10^9 nano-AIU = 1 AI Credit).
    let sol = catalog.iter().find(|m| m.id == "gpt-5.6-sol").unwrap();
    assert_eq!(sol.default_effort(None), Some("medium"));
    assert_eq!(sol.default_context_tier(None), Some("default"));
    let sol_long = &sol.pricing.as_ref().unwrap().tiers["long_context"];
    assert_eq!((sol_long.input, sol_long.output, sol_long.cache_read), (500.0, 3000.0, Some(50.0)));

    // Single-window model has no multi-tier `context_tier` toggle.
    let mai = catalog.iter().find(|m| m.id == "mai-experimental-internal").unwrap();
    assert!(mai.context_tiers.is_empty());
    assert_eq!(mai.default_effort(None), Some("medium"));

    // Initial settings pick Copilot's own defaults (`medium` effort + `default` 200K context).
    let mut s = Settings::new(&catalog, &UserDefaults::default());
    assert_eq!(s.model, "gemini-4-carbon");
    assert_eq!(s.effort.as_deref(), Some("medium"));
    assert_eq!(s.context_tier.as_deref(), Some("default"));
    assert_eq!(s.active_context_tokens(&catalog), Some(200_000));

    // Switching to GPT-5.6 Sol without an explicit override stays on Copilot's defaults (`medium` + `default`).
    s.set(&catalog, MODEL, "gpt-5.6-sol").unwrap();
    assert_eq!(s.effort.as_deref(), Some("medium"));
    assert_eq!(s.context_tier.as_deref(), Some("default"));

    // Explicit session overrides (`xhigh` + `long_context`) stick across models that support them,
    // and fall back to Copilot's default when switching to a model that does not.
    s.set(&catalog, EFFORT, "xhigh").unwrap();
    s.set(&catalog, CONTEXT_TIER, "long_context").unwrap();
    assert_eq!(s.active_context_tokens(&catalog), Some(1_000_000));
    s.set(&catalog, MODEL, "mai-experimental-internal").unwrap();
    assert_eq!(s.effort.as_deref(), Some("medium"));
    assert_eq!(s.context_tier, None);

    // User settings from `user.settings.get` (1.0.112+ `{ value, default, isDefault }` shape) and CLI flags are honored.
    let rpc_settings = json!({
        "settings": {
            "model": { "value": "gpt-5.6-sol", "default": null, "isDefault": false },
            "effortLevel": { "value": "high", "default": null, "isDefault": false },
            "contextTier": { "value": "long_context", "default": null, "isDefault": false },
            "defaultMode": { "value": "plan", "default": "interactive", "isDefault": false },
        }
    });
    let user_defs = UserDefaults::from_rpc_and_args(Some(&rpc_settings), &[]);
    let configured = Settings::new(&catalog, &user_defs);
    assert_eq!(configured.model, "gpt-5.6-sol");
    assert_eq!(configured.effort.as_deref(), Some("high"));
    assert_eq!(configured.context_tier.as_deref(), Some("long_context"));
    assert_eq!(configured.mode, Mode::Plan);

    // Per-model discovery options preserve pricing on `model` values and emit Copilot's defaults.
    let raw = models::config_options(&catalog, &Settings::new(&catalog, &UserDefaults::default()));
    let parsed = config::parse_options(&raw);
    let model_opt = parsed.iter().find(|o| o.id == MODEL).unwrap();
    let gem_val = model_opt.values.iter().find(|v| v.value == "gemini-4-carbon").unwrap();
    assert_eq!(gem_val.pricing.as_ref().unwrap().cost_tier.as_deref(), Some("medium"));
    assert_eq!(parsed.iter().find(|o| o.id == EFFORT).unwrap().current.as_deref(), Some("medium"));
    assert_eq!(parsed.iter().find(|o| o.id == CONTEXT_TIER).unwrap().current.as_deref(), Some("default"));
}

#[test]
fn parses_headless_sdk_models_list_flat_token_prices_and_single_tier_models() {
    let sdk_list = json!({
        "models": [
            { "id": "auto", "name": "Auto" },
            {
                "id": "gemini-4-carbon",
                "name": "Gemini 4 Carbon",
                "modelPickerCategory": "powerful",
                "modelPickerPriceCategory": "medium",
                "supportedReasoningEfforts": ["low", "medium", "high"],
                "capabilities": {
                    "limits": {
                        "max_context_window_tokens": 1_000_000,
                        "max_output_tokens": 64_000,
                        "max_prompt_tokens": 936_000
                    }
                },
                "billing": {
                    "tokenPrices": {
                        "inputPrice": 200,
                        "outputPrice": 1000,
                        "cachePrice": 10,
                        "cacheReadPrice": 10,
                        "cacheWritePrice": 0,
                        "contextMax": 200_000,
                        "maxPromptTokens": 200_000,
                        "batchSize": 1_000_000,
                        "longContext": {
                            "inputPrice": 200,
                            "outputPrice": 1000,
                            "cachePrice": 10,
                            "cacheReadPrice": 10,
                            "cacheWritePrice": 0,
                            "contextMax": 936_000,
                            "maxPromptTokens": 936_000
                        }
                    }
                }
            },
            {
                "id": "gpt-6-sol",
                "name": "GPT-6 Sol",
                "modelPickerPriceCategory": "medium",
                "supportedReasoningEfforts": ["none", "low", "medium", "high", "xhigh", "max"],
                "capabilities": {
                    "limits": {
                        "max_context_window_tokens": 1_000_000,
                        "max_output_tokens": 128_000,
                        "max_prompt_tokens": 872_000
                    }
                },
                "billing": {
                    "tokenPrices": {
                        "inputPrice": 250,
                        "outputPrice": 1250,
                        "contextMax": 272_000,
                        "maxPromptTokens": 272_000,
                        "batchSize": 1_000_000,
                        "longContext": {
                            "inputPrice": 500,
                            "outputPrice": 2500,
                            "contextMax": 872_000,
                            "maxPromptTokens": 872_000
                        }
                    }
                }
            },
            {
                "id": "gpt-5.3-codex",
                "name": "GPT-5.3-Codex",
                "modelPickerPriceCategory": "medium",
                "supportedReasoningEfforts": ["low", "medium", "high", "xhigh"],
                "capabilities": {
                    "limits": {
                        "max_context_window_tokens": 400_000,
                        "max_output_tokens": 128_000,
                        "max_prompt_tokens": 272_000
                    }
                },
                "billing": {
                    "tokenPrices": {
                        "inputPrice": 150,
                        "outputPrice": 600,
                        "contextMax": 272_000,
                        "maxPromptTokens": 272_000,
                        "batchSize": 1_000_000
                    }
                }
            }
        ]
    });
    let units = json!({
        "units": [
            { "modelId": "gemini-4-carbon", "unit": "ai_credits" },
            { "modelId": "gpt-6-sol", "unit": "ai_credits" },
            { "modelId": "gpt-5.3-codex", "unit": "ai_credits" }
        ]
    });

    let catalog = models::parse_catalog(&sdk_list, Some(&units));
    let carbon = catalog.iter().find(|m| m.id == "gemini-4-carbon").unwrap();
    assert_eq!(
        carbon.context_tiers.iter().map(|t| (t.id.as_str(), t.label.as_str())).collect::<Vec<_>>(),
        [("default", "200K"), ("long_context", "1M")]
    );
    let cp = carbon.pricing.as_ref().unwrap();
    assert_eq!(cp.cost_tier.as_deref(), Some("medium"));
    assert_eq!((cp.tiers["long_context"].input, cp.tiers["long_context"].output), (200.0, 1000.0));

    let sol = catalog.iter().find(|m| m.id == "gpt-6-sol").unwrap();
    assert_eq!(
        sol.context_tiers.iter().map(|t| (t.id.as_str(), t.label.as_str())).collect::<Vec<_>>(),
        [("default", "272K"), ("long_context", "1M")]
    );

    let codex = catalog.iter().find(|m| m.id == "gpt-5.3-codex").unwrap();
    assert!(codex.context_tiers.is_empty(), "single-tier model must not get a synthetic long_context tier");
}

#[test]
fn headless_and_acp_args_roundtrip_while_preserving_user_flags() {
    assert_eq!(headless_args(&["--acp".into()]), vec!["--headless", "--no-auto-update", "--stdio"]);
    assert_eq!(
        headless_args(&["--log-level".into(), "debug".into(), "--headless".into(), "--stdio".into()]),
        vec!["--log-level", "debug", "--headless", "--stdio", "--no-auto-update"]
    );
    assert_eq!(
        acp_args(&[
            "--headless".into(),
            "--no-auto-update".into(),
            "--stdio".into(),
            "--context".into(),
            "long_context".into()
        ]),
        vec!["--acp", "--context", "long_context"]
    );
    let spec = crate::provider::builtin_spec("copilot").unwrap();
    assert_eq!(spec.driver, Driver::Copilot);
    let fallback = acp_fallback_spec(&spec);
    assert_eq!(fallback.driver, Driver::Acp);
    assert_eq!(fallback.args, vec!["--acp"]);
}

struct FakeCopilotServer {
    peer: OnceLock<Peer>,
    calls: Mutex<Vec<(String, Value)>>,
    /// `session.send` leaves a shell running: the main loop goes idle but the session doesn't.
    background_shell: bool,
}

fn copilot_event(sid: &str, event: Value) -> Value {
    json!({ "sessionId": sid, "event": event })
}

impl Handler for FakeCopilotServer {
    fn on_notification(&self, _method: &str, _params: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.calls.lock().push((method.to_owned(), params.clone()));
        match method {
            "connect" => Ok(json!({ "ok": true, "protocolVersion": 3, "version": "1.0.112" })),
            "models.list" => Ok(sample_models_list()),
            "models.listTokenPriceUnits" => Ok(sample_price_units()),
            "user.settings.get" => Ok(json!({ "settings": { "model": "gemini-4-carbon" } })),
            "commands.list" => Ok(json!({ "commands": [{ "name": "compact", "description": "Compact context" }] })),
            "skills.discover" => Ok(json!({ "skills": [] })),
            "session.create" => Ok(json!({ "sessionId": "cop-sess-1" })),
            "session.resume" => Ok(json!({ "sessionId": params["sessionId"] })),
            "sessions.fork" => Ok(json!({ "sessionId": "cop-sess-fork" })),
            "session.getMessages" => Ok(json!({
                "events": [
                    {
                        "type": "user.message",
                        "data": { "content": "Fix the parser" }
                    },
                    {
                        "type": "assistant.message",
                        "data": {
                            "messageId": "history-message",
                            "reasoningText": "Inspect the grammar first.",
                            "content": "I fixed the parser."
                        }
                    },
                    {
                        "type": "tool.execution_start",
                        "data": {
                            "toolCallId": "history-tool",
                            "toolName": "view",
                            "arguments": { "path": "/tmp/parser.rs" }
                        }
                    },
                    {
                        "type": "tool.execution_complete",
                        "data": {
                            "toolCallId": "history-tool",
                            "success": true,
                            "result": { "content": "fn parse() {}" }
                        }
                    }
                ]
            })),
            "session.model.getCurrent" => Ok(json!({ "modelId": "gemini-4-carbon" })),
            "session.model.switchTo" => Ok(json!({ "modelId": params["modelId"] })),
            "session.mode.set" => Ok(json!({})),
            "session.permissions.setApproveAll" => {
                assert!(params.get("enabled").and_then(Value::as_bool).is_some());
                Ok(json!({ "success": true }))
            }
            "session.tasks.list" => Ok(json!({ "tasks": [
                { "id": "shell-1", "type": "shell", "status": "running", "description": "",
                  "command": "gh pr checks 3819 --watch", "attachmentMode": "attached" },
                { "id": "shell-0", "type": "shell", "status": "completed", "description": "ls", "command": "ls" },
            ] })),
            "session.tasks.cancel" => Ok(json!({ "cancelled": true })),
            "session.abort" => Ok(json!({})),
            "session.usage.getMetrics" => Ok(json!({
                "totalNanoAiu": 4_211_400_000_000.0,
                "totalPremiumRequestCost": 12.0,
            })),
            "auth.getStatus" => Ok(json!({ "isAuthenticated": true, "authType": "user", "login": "octocat" })),
            "session.metadata.getContextAttribution" => Ok(json!({
                "contextAttribution": {
                    "totalTokens": 405_200,
                    "limit": 1_000_000,
                    "promptTokenLimit": 936_000,
                    "bufferTokens": 64_000,
                    "compactionThreshold": 800_000,
                    "modelId": "gemini-4-carbon",
                    "entries": [
                        { "kind": "system", "id": "system:root", "label": "System", "tokens": 223_000 },
                        { "kind": "system", "id": "system:prompt", "label": "System Prompt", "tokens": 20_000, "parentId": "system:root" },
                        { "kind": "toolDefinition", "id": "toolDefinition:bash", "label": "bash", "tokens": 203_000, "parentId": "system:root" },
                        { "kind": "tool", "id": "tool:bash", "label": "bash", "tokens": 69_000 }
                    ]
                }
            })),
            "session.history.compact" => Ok(json!({
                "success": true,
                "tokensRemoved": 250_000,
                "messagesRemoved": 12,
                "contextWindow": {
                    "currentTokens": 155_200,
                    "tokenLimit": 1_000_000,
                    "systemTokens": 20_000,
                    "toolDefinitionsTokens": 100_000,
                    "conversationTokens": 35_200
                }
            })),
            "session.send"
                if self.background_shell && params.get("mode").and_then(Value::as_str) == Some("immediate") =>
            {
                Ok(json!({ "messageId": "msg-steer" }))
            }
            "session.send" if self.background_shell => {
                if let Some(peer) = self.peer.get().cloned() {
                    let sid = params["sessionId"].as_str().unwrap_or("cop-sess-1").to_owned();
                    std::thread::spawn(move || {
                        for event in [
                            json!({ "id": "b1", "type": "assistant.turn_start", "data": { "turnId": "t1" } }),
                            json!({ "id": "b2", "type": "assistant.idle", "data": {} }),
                            json!({ "id": "b3", "type": "session.background_tasks_changed", "data": {} }),
                        ] {
                            let _ = peer.notify("session.event", copilot_event(&sid, event));
                        }
                    });
                }
                Ok(json!({ "messageId": "msg-1" }))
            }
            "session.send" => {
                if let Some(peer) = self.peer.get().cloned() {
                    let sid = params["sessionId"].as_str().unwrap_or("cop-sess-1").to_owned();
                    std::thread::spawn(move || {
                        let _ = peer.notify(
                            "session.event",
                            json!({
                                "sessionId": sid,
                                "event": {
                                    "id": "e1",
                                    "type": "session.usage_info",
                                    "data": { "currentTokens": 42_000, "tokenLimit": 1_000_000 }
                                }
                            }),
                        );
                        let _ = peer.notify(
                            "session.event",
                            json!({
                                "sessionId": sid,
                                "event": {
                                    "id": "e2",
                                    "type": "assistant.message_delta",
                                    "data": { "messageId": "m1", "deltaContent": "Hello from 1M context!" }
                                }
                            }),
                        );
                        let _ = peer.notify(
                            "session.event",
                            json!({
                                "sessionId": sid,
                                "event": {
                                    "id": "e3",
                                    "type": "session.idle",
                                    "data": { "aborted": false, "mode": "interactive" }
                                }
                            }),
                        );
                    });
                }
                Ok(json!({ "messageId": "msg-1" }))
            }
            _ => Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}"))),
        }
    }
}

struct CollectUpdates(Mutex<Vec<Value>>);

impl Handler for CollectUpdates {
    fn on_notification(&self, method: &str, params: Value) {
        if method == "session/update" {
            self.0.lock().push(params["update"].clone());
        }
    }

    fn on_request(&self, method: &str, _params: Value) -> Result<Value, (i64, String)> {
        Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}")))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shim_creates_session_with_copilot_defaults_switches_tiers_and_streams_turns() {
    let server =
        Arc::new(FakeCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()), background_shell: false });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates.clone(), move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();

    let init: Value = client.request("initialize", json!({}), None).await.unwrap();
    assert_eq!(init["agentInfo"]["version"], "1.0.112");
    assert_eq!(init["agentCapabilities"]["_meta"]["openidea"]["steer"], true);

    let created: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();
    assert_eq!(created["sessionId"], "cop-sess-1");

    // Verify `session.create` sent `"trustWorkingDirectory": "session"`, `gemini-4-carbon`,
    // and Copilot's own defaults (`reasoningEffort: "medium"` and `contextTier: "default"`).
    {
        let calls = server.calls.lock();
        let (_, create_params) = calls.iter().find(|(m, _)| m == "session.create").unwrap();
        assert_eq!(create_params["trustWorkingDirectory"], "session");
        assert_eq!(create_params["model"], "gemini-4-carbon");
        assert_eq!(create_params["reasoningEffort"], "medium");
        assert_eq!(create_params["contextTier"], "default");
    }

    // Switch Context Size up to 1M (`long_context`) and Effort to `high` live via `session/set_config_option`.
    let _: Value = client
        .request(
            "session/set_config_option",
            json!({
                "sessionId": "cop-sess-1",
                "configId": "reasoning_effort",
                "value": "high"
            }),
            None,
        )
        .await
        .unwrap();
    let switched_1m: Value = client
        .request(
            "session/set_config_option",
            json!({
                "sessionId": "cop-sess-1",
                "configId": "context_tier",
                "value": "long_context"
            }),
            None,
        )
        .await
        .unwrap();
    let opts_1m = config::options_of(&switched_1m);
    assert_eq!(opts_1m.iter().find(|o| o.id == "context_tier").unwrap().current.as_deref(), Some("long_context"));

    // Run a turn and verify 1M usage_update + streamed message chunk.
    let prompt_res: Value = client
        .request(
            "session/prompt",
            json!({
                "sessionId": "cop-sess-1",
                "prompt": [{ "type": "text", "text": "Explain architecture" }]
            }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(prompt_res["stopReason"], "end_turn");
    {
        let seen = updates.0.lock();
        assert!(
            seen.iter().any(|u| u["sessionUpdate"] == "usage_update" && u["size"] == 1_000_000 && u["used"] == 42_000)
        );
        assert!(
            seen.iter().any(
                |u| u["sessionUpdate"] == "agent_message_chunk" && u["content"]["text"] == "Hello from 1M context!"
            )
        );
    }

    // Switch Context Size back down to 200K (`default`) live via `session/set_config_option`.
    let switched: Value = client
        .request(
            "session/set_config_option",
            json!({
                "sessionId": "cop-sess-1",
                "configId": "context_tier",
                "value": "default"
            }),
            None,
        )
        .await
        .unwrap();
    let opts = config::options_of(&switched);
    assert_eq!(opts.iter().find(|o| o.id == "context_tier").unwrap().current.as_deref(), Some("default"));
    {
        let calls = server.calls.lock();
        let (_, sw_params) = calls.iter().rfind(|(m, _)| m == "session.model.switchTo").unwrap();
        assert_eq!(sw_params["modelId"], "gemini-4-carbon");
        assert_eq!(sw_params["reasoningEffort"], "high");
        assert_eq!(sw_params["contextTier"], "default");
    }
    // Switching context_tier immediately emits an updated `usage_update` with `size: 200_000`.
    assert!(
        updates
            .0
            .lock()
            .iter()
            .any(|u| u["sessionUpdate"] == "usage_update" && u["size"] == 200_000 && u["used"] == 42_000)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shim_loads_and_replays_copilot_history() {
    let server =
        Arc::new(FakeCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()), background_shell: false });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates.clone(), move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();

    let init: Value = client.request("initialize", json!({}), None).await.unwrap();
    assert!(init["agentCapabilities"]["sessionCapabilities"]["fork"].is_object());
    let loaded: Value = client
        .request("session/load", json!({ "sessionId": "cop-sess-1", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();
    assert_eq!(loaded["sessionId"], "cop-sess-1");

    assert!(
        server
            .calls
            .lock()
            .iter()
            .any(|(method, params)| { method == "session.getMessages" && params["sessionId"] == "cop-sess-1" })
    );
    let seen = updates.0.lock();
    assert!(
        seen.iter().any(|u| u["sessionUpdate"] == "user_message_chunk" && u["content"]["text"] == "Fix the parser")
    );
    assert!(
        seen.iter().any(
            |u| u["sessionUpdate"] == "agent_thought_chunk" && u["content"]["text"] == "Inspect the grammar first."
        )
    );
    assert!(
        seen.iter()
            .any(|u| u["sessionUpdate"] == "agent_message_chunk" && u["content"]["text"] == "I fixed the parser.")
    );
    assert!(seen.iter().any(|u| u["sessionUpdate"] == "tool_call" && u["toolCallId"] == "history-tool"));
    assert!(seen.iter().any(|u| u["sessionUpdate"] == "tool_call_update" && u["toolCallId"] == "history-tool"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shim_forks_copilot_sessions_and_resumes_the_new_id() {
    let server =
        Arc::new(FakeCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()), background_shell: false });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates, move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();

    let _: Value = client.request("initialize", json!({}), None).await.unwrap();
    let forked: Value = client
        .request("session/fork", json!({ "sessionId": "cop-sess-1", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();
    assert_eq!(forked["sessionId"], "cop-sess-fork");
    let calls = server.calls.lock();
    assert!(calls.iter().any(|(method, params)| method == "sessions.fork" && params["sessionId"] == "cop-sess-1"));
    assert!(calls.iter().any(|(method, params)| method == "session.resume" && params["sessionId"] == "cop-sess-fork"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shim_forwards_disabled_mcp_servers_on_create_and_resume() {
    let server =
        Arc::new(FakeCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()), background_shell: false });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates, move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();

    let _: Value = client.request("initialize", json!({}), None).await.unwrap();
    let disabled = json!(["datadog", "github-mcp-server", "linear", "playwright", "slack-official"]);
    let _: Value = client
        .request(
            "session/new",
            json!({
                "cwd": "/tmp",
                "mcpServers": [],
                "_meta": { "openidea": { "mcpServersOff": disabled } }
            }),
            None,
        )
        .await
        .unwrap();
    let _: Value = client
        .request(
            "session/load",
            json!({
                "sessionId": "cop-sess-1",
                "cwd": "/tmp",
                "mcpServers": [],
                "_meta": { "openidea": { "mcpServersOff": disabled } }
            }),
            None,
        )
        .await
        .unwrap();

    let calls = server.calls.lock();
    let (_, create_params) = calls.iter().find(|(m, _)| m == "session.create").unwrap();
    assert_eq!(create_params["disabledMcpServers"], disabled);
    let (_, resume_params) = calls.iter().find(|(m, _)| m == "session.resume").unwrap();
    assert_eq!(resume_params["disabledMcpServers"], disabled);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn assistant_idle_ends_turn_with_background_shells_and_autonomous_turns_steer_and_abort() {
    let server =
        Arc::new(FakeCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()), background_shell: true });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates.clone(), move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();
    let init: Value = client.request("initialize", json!({}), None).await.unwrap();
    assert_eq!(init["agentCapabilities"]["_meta"]["openidea"]["backgroundTasks"], true);
    let _: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();

    // `assistant.idle` finishes the turn even though `session.idle` is deferred while `shell-1` runs.
    let res: Value = tokio::time::timeout(
        Duration::from_secs(5),
        client.request(
            "session/prompt",
            json!({ "sessionId": "cop-sess-1", "prompt": [{ "type": "text", "text": "watch CI" }] }),
            None,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(res["stopReason"], "end_turn");
    assert!(!server.calls.lock().iter().any(|(m, _)| m == "session.abort"));

    // The running shell still shows as a background task on the Ready session and can be stopped.
    let mut shown = None;
    for _ in 0..500 {
        shown = updates.0.lock().iter().find(|u| u["sessionUpdate"] == crate::BACKGROUND_TASKS_UPDATE).cloned();
        if shown.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        shown.unwrap()["tasks"],
        json!([{ "task_id": "shell-1", "task_type": "local_bash", "description": "gh pr checks 3819 --watch" }])
    );

    let _: Value = client
        .request("_openidea/stop_task", json!({ "sessionId": "cop-sess-1", "taskId": "shell-1" }), None)
        .await
        .unwrap();
    assert!(
        server
            .calls
            .lock()
            .iter()
            .any(|(m, p)| m == "session.tasks.cancel" && p["sessionId"] == "cop-sess-1" && p["id"] == "shell-1")
    );

    // When the shell wakes the main loop autonomously, steering joins it and Stop aborts it.
    let peer = server.peer.get().unwrap();
    let event = |kind: &str| {
        peer.notify("session.event", copilot_event("cop-sess-1", json!({"type": kind, "data": {}}))).unwrap();
    };
    let wait = async |state: &str| {
        tokio::time::timeout(Duration::from_secs(3), async {
            while !updates
                .0
                .lock()
                .iter()
                .any(|u| u["sessionUpdate"] == crate::SESSION_STATE_UPDATE && u["state"] == state)
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    };
    event("assistant.turn_start");
    wait("running").await;
    let _: Value = client
        .request(
            "_openidea/steer",
            json!({ "sessionId": "cop-sess-1", "prompt": [{ "type": "text", "text": "check logs too" }] }),
            None,
        )
        .await
        .unwrap();
    assert!(
        server
            .calls
            .lock()
            .iter()
            .any(|(m, p)| { m == "session.send" && p["prompt"] == "check logs too" && p["mode"] == "immediate" })
    );
    client.notify("session/cancel", json!({ "sessionId": "cop-sess-1" })).unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !server.calls.lock().iter().any(|(m, p)| m == "session.abort" && p["sessionId"] == "cop-sess-1") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Stop must abort the autonomous turn");
    event("session.idle");
    wait("idle").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn autopilot_ignores_intermediate_assistant_idle_and_cancel_marks_assistant_idle_aborted() {
    struct ManualCopilotServer {
        peer: OnceLock<Peer>,
        calls: Mutex<Vec<(String, Value)>>,
    }
    impl Handler for ManualCopilotServer {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            self.calls.lock().push((method.to_owned(), params));
            match method {
                "ping" => Ok(json!({ "protocolVersion": 3, "serverVersion": "1.0.129" })),
                "models.list" => Ok(json!({
                    "models": [{
                        "id": "gemini-4-neon",
                        "name": "Gemini 4 Neon",
                        "capabilities": { "limits": { "max_context_window_tokens": 200_000 } }
                    }]
                })),
                "models.listTokenPriceUnits" => Ok(json!({ "units": {} })),
                "user.settings.get" => Ok(json!({})),
                "session.create" => Ok(json!({ "sessionId": "cop-manual-1" })),
                "session.mode.set" | "session.permissions.setApproveAll" | "session.abort" => Ok(json!({})),
                "session.send" => Ok(json!({ "messageId": "msg-1" })),
                "commands.list" => Ok(json!({ "commands": [] })),
                "skills.discover" => Ok(json!({ "skills": [] })),
                _ => Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}"))),
            }
        }
    }

    let server = Arc::new(ManualCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()) });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates, move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();
    let _: Value = client.request("initialize", json!({}), None).await.unwrap();
    let _: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();

    // 1) In interactive mode, cancelling before `assistant.idle` reports `cancelled` even if `data` omits `aborted`.
    let prompt_client = client.clone();
    let interactive_turn = tokio::spawn(async move {
        prompt_client
            .request::<_, Value>(
                "session/prompt",
                json!({ "sessionId": "cop-manual-1", "prompt": [{ "type": "text", "text": "work" }] }),
                None,
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while !server.calls.lock().iter().any(|(m, _)| m == "session.send") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    client.notify("session/cancel", json!({ "sessionId": "cop-manual-1" })).unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !server.calls.lock().iter().any(|(m, _)| m == "session.abort") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let peer = server.peer.get().unwrap();
    peer.notify("session.event", copilot_event("cop-manual-1", json!({ "type": "assistant.idle", "data": {} })))
        .unwrap();
    let res = tokio::time::timeout(Duration::from_secs(3), interactive_turn).await.unwrap().unwrap().unwrap();
    assert_eq!(res["stopReason"], "cancelled");

    // 2) The `session.idle` of that turn may come after the next prompt: it must not end the new turn.
    let prompt_client = client.clone();
    let next_turn = tokio::spawn(async move {
        prompt_client
            .request::<_, Value>(
                "session/prompt",
                json!({ "sessionId": "cop-manual-1", "prompt": [{ "type": "text", "text": "next" }] }),
                None,
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while server.calls.lock().iter().filter(|(m, _)| m == "session.send").count() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let event = |kind: &str| {
        peer.notify("session.event", copilot_event("cop-manual-1", json!({ "type": kind, "data": {} }))).unwrap();
    };
    event("session.idle");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!next_turn.is_finished(), "the previous turn's session.idle must not end the new turn");
    event("assistant.turn_start");
    event("session.idle");
    let res = tokio::time::timeout(Duration::from_secs(3), next_turn).await.unwrap().unwrap().unwrap();
    assert_eq!(res["stopReason"], "end_turn");

    // 3) In autopilot mode, intermediate `assistant.idle` must NOT terminate the turn early.
    let _: Value = client
        .request(
            "session/set_config_option",
            json!({ "sessionId": "cop-manual-1", "configId": "mode", "value": "autopilot" }),
            None,
        )
        .await
        .unwrap();
    let prompt_client = client.clone();
    let autopilot_turn = tokio::spawn(async move {
        prompt_client
            .request::<_, Value>(
                "session/prompt",
                json!({ "sessionId": "cop-manual-1", "prompt": [{ "type": "text", "text": "auto" }] }),
                None,
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while server.calls.lock().iter().filter(|(m, _)| m == "session.send").count() < 3 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.notify("session.event", copilot_event("cop-manual-1", json!({ "type": "assistant.idle", "data": {} })))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!autopilot_turn.is_finished(), "autopilot turn must survive intermediate assistant.idle");
    peer.notify(
        "session.event",
        copilot_event(
            "cop-manual-1",
            json!({ "type": "session.autopilot_stopped", "data": { "reason": "task_complete" } }),
        ),
    )
    .unwrap();
    let res = tokio::time::timeout(Duration::from_secs(3), autopilot_turn).await.unwrap().unwrap().unwrap();
    assert_eq!(res["stopReason"], "end_turn");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_new_and_load_forward_staged_skill_directories_and_disabled_skills() {
    let server =
        Arc::new(FakeCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()), background_shell: false });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates, move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();
    let _: Value = client.request("initialize", json!({}), None).await.unwrap();
    let meta = json!({
        "openidea": {
            "skills": {
                "copilotSkillDirectories": ["/farm/task-1/copilot"],
                "copilotDisabledSkills": ["muted", "off"],
            }
        }
    });
    let _: Value =
        client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [], "_meta": meta }), None).await.unwrap();
    let _: Value = client
        .request(
            "session/load",
            json!({ "sessionId": "cop-sess-1", "cwd": "/tmp", "mcpServers": [], "_meta": meta }),
            None,
        )
        .await
        .unwrap();

    let calls = server.calls.lock();
    for method in ["session.create", "session.resume"] {
        let params = calls.iter().find_map(|(m, p)| (m == method).then_some(p)).expect(method);
        assert_eq!(params["skillDirectories"], json!(["/farm/task-1/copilot"]), "{method}: {params}");
        assert_eq!(params["disabledSkills"], json!(["muted", "off"]), "{method}: {params}");
        assert!(params.get("enableConfigDiscovery").is_none(), "{method} must not auto-enable workspace MCP discovery");
    }
}

#[test]
fn translates_context_attribution_without_double_counting_parent_rollups() {
    let payload = json!({
        "contextAttribution": {
            "totalTokens": 405_200,
            "limit": 1_000_000,
            "bufferTokens": 64_000,
            "compactionThreshold": 800_000,
            "modelId": "gemini-4-carbon",
            "entries": [
                { "kind": "system", "id": "system:root", "label": "System", "tokens": 223_000 },
                { "kind": "system", "id": "system:prompt", "label": "System Prompt", "tokens": 20_000, "parentId": "system:root" },
                { "kind": "toolDefinition", "id": "toolDefinition:bash", "label": "bash", "tokens": 120_000, "parentId": "system:root" },
                { "kind": "toolDefinition", "id": "toolDefinition:view", "label": "view", "tokens": 83_000, "parentId": "system:root" },
                { "kind": "tool", "id": "tool:bash", "label": "bash", "tokens": 69_000 },
                { "kind": "plugin", "id": "plugin:git", "label": "git", "tokens": 5_000 },
                { "kind": "skill", "id": "skill:pr", "label": "pr", "tokens": 5_000, "parentId": "plugin:git" }
            ]
        }
    });
    let usage = context_usage_from_attribution(&payload, "fallback", None).unwrap();
    assert_eq!(usage.total_tokens, 405_200);
    assert_eq!(usage.max_tokens, 1_000_000);
    assert_eq!(usage.reserved_tokens, Some(64_000));
    assert_eq!(usage.auto_compact_threshold, Some(800_000));
    assert_eq!(usage.is_auto_compact_enabled, Some(true));
    assert_eq!(
        usage.categories,
        vec![
            AgentContextCategory {
                name: "System prompt".into(),
                tokens: 20_000,
                kind: Some("used".into()),
                group: Some("System".into()),
            },
            AgentContextCategory {
                name: "Tool Definitions".into(),
                tokens: 203_000,
                kind: Some("used".into()),
                group: Some("System".into()),
            },
            AgentContextCategory {
                name: "Tool Results".into(),
                tokens: 69_000,
                kind: Some("used".into()),
                group: Some("User Context".into()),
            },
            AgentContextCategory {
                name: "Messages".into(),
                tokens: 108_200,
                kind: Some("used".into()),
                group: Some("User Context".into()),
            },
            AgentContextCategory {
                name: "Skills".into(),
                tokens: 5_000,
                kind: Some("used".into()),
                group: Some("User Context".into()),
            },
            AgentContextCategory { name: "Free space".into(), tokens: 530_800, kind: Some("free".into()), group: None },
        ]
    );
}

#[test]
fn translates_context_info_and_usage_snapshot_fallbacks() {
    let info = json!({
        "contextInfo": {
            "modelName": "claude-sonnet-4.5",
            "systemTokens": 12_000,
            "toolDefinitionsTokens": 48_000,
            "conversationTokens": 40_000,
            "totalTokens": 100_000,
            "limit": 200_000,
            "bufferTokens": 20_000,
            "compactionThreshold": 160_000
        }
    });
    let from_info = context_usage_from_context_info(&info, "fallback", None).unwrap();
    assert_eq!(from_info.reserved_tokens, Some(20_000));
    assert_eq!(
        from_info.categories.iter().map(|c| (c.name.as_str(), c.tokens, c.group.as_deref())).collect::<Vec<_>>(),
        vec![
            ("System prompt", 12_000, Some("System")),
            ("Tool Definitions", 48_000, Some("System")),
            ("Messages", 40_000, Some("User Context")),
            ("Free space", 80_000, None),
        ]
    );

    let from_snap = context_usage_from_snapshot(
        &UsageSnapshot {
            current_tokens: 50_000,
            token_limit: 200_000,
            system_tokens: Some(10_000),
            tool_definitions_tokens: Some(25_000),
            conversation_tokens: Some(15_000),
        },
        "gpt-5.6-sol",
    );
    assert_eq!(from_snap.total_tokens, 50_000);
    assert_eq!(from_snap.max_tokens, 200_000);
    assert_eq!(from_snap.categories.len(), 4);
}

#[test]
fn accumulates_copilot_credits_across_turns_subagents_and_compaction() {
    let mut tr = EventTranslator::default();
    let first = tr.translate(
        "s1",
        &json!({
            "type": "session.usage_info",
            "data": { "currentTokens": 40_000, "tokenLimit": 200_000, "systemTokens": 10_000, "toolDefinitionsTokens": 20_000, "conversationTokens": 10_000 }
        }),
        Some(200_000),
    );
    assert_eq!(first.updates[0].1["used"], 40_000);
    assert!(first.updates[0].1.get("cost").is_none());

    // Main-agent usage reports 1.5 credits; subagent usage adds 0.5 credits -> 2.0 credits total.
    let main_usage = tr.translate(
        "s1",
        &json!({
            "type": "assistant.usage",
            "data": { "inputTokens": 45_000, "copilotUsage": { "totalNanoAiu": 1_500_000_000.0 } }
        }),
        Some(200_000),
    );
    assert_eq!(main_usage.updates[0].1["cost"]["currency"], "credits");
    assert!((main_usage.updates[0].1["cost"]["amount"].as_f64().unwrap() - 1.5).abs() < 1e-6);

    let sub_usage = tr.translate(
        "s1",
        &json!({
            "type": "assistant.usage",
            "agentId": "sub-1",
            "data": { "inputTokens": 12_000, "copilotUsage": { "totalNanoAiu": 500_000_000.0 } }
        }),
        Some(200_000),
    );
    assert_eq!(sub_usage.updates[0].1["used"], 45_000);
    assert!((sub_usage.updates[0].1["cost"]["amount"].as_f64().unwrap() - 2.0).abs() < 1e-6);

    // Compaction updates token count while keeping accumulated credits.
    let compacted = tr.translate(
        "s1",
        &json!({
            "type": "session.compaction_complete",
            "data": { "success": true, "postCompactionTokens": 22_000, "tokenLimit": 200_000 }
        }),
        Some(200_000),
    );
    assert_eq!(compacted.updates[0].1["used"], 22_000);
    assert!((compacted.updates[0].1["cost"]["amount"].as_f64().unwrap() - 2.0).abs() < 1e-6);
}

#[test]
fn available_commands_includes_compact_when_omitted_by_server() {
    let cmds = translate::available_commands(Some(&json!({ "commands": [{ "name": "review" }] })), None);
    assert!(cmds.iter().any(|c| c["name"] == "compact"));
    assert!(cmds.iter().any(|c| c["name"] == "review"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn context_usage_rpc_and_compact_command_work_end_to_end() {
    let server =
        Arc::new(FakeCopilotServer { peer: OnceLock::new(), calls: Mutex::new(Vec::new()), background_shell: false });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let server_clone = server.clone();
    let client = attach(updates.clone(), move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, server_clone.clone(), Framing::ContentLength);
        let _ = server_clone.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();

    let init: Value = client.request("initialize", json!({}), None).await.unwrap();
    assert_eq!(init["agentCapabilities"]["_meta"]["openidea"]["contextUsage"], true);
    let _: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();

    let ctx: AgentContextUsage =
        client.request("_openidea/context_usage", json!({ "sessionId": "cop-sess-1" }), None).await.unwrap();
    assert_eq!(ctx.total_tokens, 405_200);
    assert_eq!(ctx.max_tokens, 1_000_000);
    assert_eq!(ctx.reserved_tokens, Some(64_000));
    let account: Value = client.request("_openidea/account", json!({ "sessionId": "cop-sess-1" }), None).await.unwrap();
    assert_eq!(account, "octocat");
    assert!(ctx.categories.iter().any(|c| c.name == "System prompt" && c.group.as_deref() == Some("System")));
    assert!(ctx.categories.iter().any(|c| c.name == "Tool Definitions" && c.group.as_deref() == Some("System")));
    assert!(ctx.categories.iter().any(|c| c.name == "Tool Results" && c.group.as_deref() == Some("User Context")));
    assert!(ctx.categories.iter().any(|c| c.name == "Messages" && c.group.as_deref() == Some("User Context")));

    // Syncing metrics updated usage_update with credits cost.
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(updates.0.lock().iter().any(|u| {
        u["sessionUpdate"] == "usage_update"
            && u["used"] == 405_200
            && u["cost"]["currency"] == "credits"
            && (u["cost"]["amount"].as_f64().unwrap_or(0.0) - 4211.4).abs() < 0.01
    }));

    // `/compact` invokes `session.history.compact` instead of `session.send`.
    let res: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": "cop-sess-1", "prompt": [{ "type": "text", "text": "/compact keep PR notes" }] }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(res["stopReason"], "end_turn");
    assert!(server.calls.lock().iter().any(|(m, p)| {
        m == "session.history.compact"
            && p["sessionId"] == "cop-sess-1"
            && p["trigger"] == "manual"
            && p["customInstructions"] == "keep PR notes"
    }));
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(updates.0.lock().iter().any(|u| u["sessionUpdate"] == "usage_update" && u["used"] == 155_200));
}

#[test]
fn available_commands_preserves_input_choices() {
    let cmds = json!({
        "commands": [
            {
                "name": "skills",
                "description": "Manage skills for enhanced capabilities",
                "input": {
                    "hint": "[list|info|reload]",
                    "choices": [
                        { "name": "list", "description": "List all available skills" },
                        { "name": "info", "description": "Show details for a skill" },
                        { "name": "INFO", "description": "Duplicate ignored" },
                        { "name": "", "description": "Empty ignored" },
                        { "name": "reload", "description": "Reload skills from disk" }
                    ]
                }
            },
            {
                "name": "subconscious",
                "description": "Manage memory",
                "input": {
                    "choices": [{ "name": "run", "description": "Consolidate now" }]
                }
            }
        ]
    });
    let list = super::translate::available_commands(Some(&cmds), None);
    let parsed = crate::config::commands_of(&json!({ "availableCommands": list }), "copilot");
    // Then the built-in /compact.
    assert_eq!(parsed.len(), 3);
    assert_eq!(parsed[2].name, "compact");
    assert_eq!(parsed[0].name, "skills");
    assert_eq!(parsed[0].hint.as_deref(), Some("[list|info|reload]"));
    assert_eq!(
        parsed[0].choices,
        vec![
            crate::AgentCommandChoice { name: "list".into(), description: "List all available skills".into() },
            crate::AgentCommandChoice { name: "info".into(), description: "Show details for a skill".into() },
            crate::AgentCommandChoice { name: "reload".into(), description: "Reload skills from disk".into() },
        ]
    );
    assert_eq!(parsed[1].name, "subconscious");
    assert_eq!(parsed[1].hint, None);
    assert_eq!(
        parsed[1].choices,
        vec![crate::AgentCommandChoice { name: "run".into(), description: "Consolidate now".into() }]
    );
}

#[test]
fn catalog_data_roundtrips_models_efforts_context_tiers_and_pricing() {
    let entries = models::parse_catalog(&sample_models_list(), Some(&sample_price_units()));
    let defaults = UserDefaults::default();
    let settings = Settings::new(&entries, &defaults);
    let saved = crate::catalogs::CatalogData {
        config: config::options_of(&json!({ "configOptions": models::config_options(&entries, &settings) })),
        thought_levels: models::per_model_options(&entries, &defaults)
            .into_iter()
            .map(|(id, opts)| {
                let parsed =
                    if opts.is_empty() { Vec::new() } else { config::options_of(&json!({ "configOptions": opts })) };
                (id, parsed)
            })
            .collect(),
        refreshed_at_ms: None,
    };

    let restored = models::entries_from_catalog_data(&saved);
    assert_eq!(
        restored.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        entries.iter().map(|m| m.id.as_str()).collect::<Vec<_>>()
    );
    let restored_sol = restored.iter().find(|m| m.id == "gpt-5.6-sol").unwrap();
    let orig_sol = entries.iter().find(|m| m.id == "gpt-5.6-sol").unwrap();
    assert_eq!(restored_sol.name, orig_sol.name);
    assert_eq!(restored_sol.description, orig_sol.description);
    assert_eq!(restored_sol.efforts, orig_sol.efforts);
    assert_eq!(restored_sol.default_effort, orig_sol.default_effort);
    assert_eq!(restored_sol.context_tiers, orig_sol.context_tiers);
    assert_eq!(restored_sol.default_context_tokens, orig_sol.default_context_tokens);
    assert_eq!(restored_sol.max_context_tokens, orig_sol.max_context_tokens);
    assert_eq!(restored_sol.pricing, orig_sol.pricing);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_session_uses_cached_catalog_without_calling_models_list() {
    struct NoModelsServer {
        models_calls: Mutex<usize>,
    }

    impl Handler for NoModelsServer {
        fn on_notification(&self, _: &str, _: Value) {}

        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            match method {
                "connect" => Ok(json!({ "version": "1.0.124" })),
                "models.list" | "models.listTokenPriceUnits" => {
                    *self.models_calls.lock() += 1;
                    Err((codes::INTERNAL_ERROR, "network error: ETIMEDOUT".into()))
                }
                "user.settings.get" => Ok(json!({ "settings": {} })),
                "commands.list" => Ok(json!({ "commands": [] })),
                "skills.discover" => Ok(json!({ "skills": [] })),
                "session.resume" => Ok(json!({ "sessionId": params["sessionId"] })),
                "session.model.getCurrent" => Ok(json!({
                    "modelId": "gpt-5.6-sol",
                    "reasoningEffort": "high",
                    "contextTier": "long_context",
                })),
                "session.getMessages" => Ok(json!({ "events": [] })),
                "session.usage.getMetrics" => Ok(json!({})),
                _ => Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}"))),
            }
        }
    }

    let cache = Arc::new(super::CatalogCache::default());
    let key = "test-cache-fresh-resume-key".to_owned();
    let entries = Arc::new(models::parse_catalog(&sample_models_list(), Some(&sample_price_units())));
    cache.store(&key, entries);
    let fetched_before = cache.get(&key).unwrap().fetched_at;

    let server = Arc::new(NoModelsServer { models_calls: Mutex::new(0) });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let srv_peer_slot = Arc::new(Mutex::new(None));
    let srv_peer_slot_c = srv_peer_slot.clone();
    let srv_clone = server.clone();
    let client = super::attach_with_context(updates, Vec::new(), Some(key.clone()), cache.clone(), move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        *srv_peer_slot_c.lock() = Some(Peer::connect_framed(br, bw, srv_clone, Framing::ContentLength));
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap();

    let _: Value = client.request("initialize", json!({}), None).await.unwrap();
    let loaded: Value = client
        .request("session/load", json!({ "sessionId": "cop-cached-1", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();
    assert_eq!(loaded["sessionId"], "cop-cached-1");
    assert_eq!(*server.models_calls.lock(), 0, "resume_session must not call models.list on a fresh cache hit");

    let opts = config::options_of(&loaded);
    assert_eq!(opts.iter().find(|o| o.id == "model").unwrap().current.as_deref(), Some("gpt-5.6-sol"));
    assert_eq!(opts.iter().find(|o| o.id == "reasoning_effort").unwrap().current.as_deref(), Some("high"));
    assert_eq!(opts.iter().find(|o| o.id == "context_tier").unwrap().current.as_deref(), Some("long_context"));
    assert_eq!(cache.get(&key).unwrap().fetched_at, fetched_before, "reading a cached catalog must not extend its TTL");
}

#[test]
fn fallback_for_rpc_error_treats_rate_limits_and_data_timeouts_as_transient() {
    let rate_limit = ide_jsonrpc::RpcError::Server {
        code: codes::INTERNAL_ERROR,
        message: "HTTP 429 Too Many Requests".into(),
        data: None,
    };
    assert_eq!(super::fallback_for_rpc_error(&rate_limit, true), super::AcpFallback::None);

    let data_rate_limit = ide_jsonrpc::RpcError::Server {
        code: codes::INTERNAL_ERROR,
        message: "Internal error".into(),
        data: Some(json!({ "details": "upstream rate limit exceeded (429)" })),
    };
    assert_eq!(super::fallback_for_rpc_error(&data_rate_limit, true), super::AcpFallback::None);

    let data_timeout = ide_jsonrpc::RpcError::Server {
        code: codes::INTERNAL_ERROR,
        message: "Internal error".into(),
        data: Some(json!({ "details": "upstream request timed out" })),
    };
    assert_eq!(super::fallback_for_rpc_error(&data_timeout, true), super::AcpFallback::None);

    let proto =
        ide_jsonrpc::RpcError::Server { code: codes::METHOD_NOT_FOUND, message: "Method not found".into(), data: None };
    assert_eq!(super::fallback_for_rpc_error(&proto, true), super::AcpFallback::Sticky);
}

#[test]
fn parse_token_label_and_custom_context_tiers_roundtrip() {
    assert_eq!(models::parse_token_label("200K"), Some(200_000));
    assert_eq!(models::parse_token_label("1M"), Some(1_000_000));
    assert_eq!(models::parse_token_label("1.5M tokens"), Some(1_500_000));
    assert_eq!(models::parse_token_label("128k ctx"), Some(128_000));
    assert_eq!(models::parse_token_label("GPT-4 128K"), Some(128_000));
    assert_eq!(models::parse_token_label("1,000,000"), Some(1_000_000));
    assert_eq!(models::parse_token_label("custom"), None);

    let saved = crate::catalogs::CatalogData {
        config: config::options_of(&json!({
            "configOptions": [{
                "id": MODEL,
                "name": "Model",
                "category": MODEL,
                "currentValue": "custom-m",
                "options": [{ "value": "custom-m", "name": "Custom Model" }]
            }]
        })),
        thought_levels: [(
            "custom-m".into(),
            config::options_of(&json!({
                "configOptions": [{
                    "id": CONTEXT_TIER,
                    "name": "Context Size",
                    "category": CONTEXT_TIER,
                    "currentValue": "default",
                    "options": [
                        { "value": "default", "name": "200K", "description": "Standard tier" },
                        { "value": "extended", "name": "Extended", "description": "Future custom tier" }
                    ]
                }]
            })),
        )]
        .into_iter()
        .collect(),
        refreshed_at_ms: None,
    };
    let restored = models::entries_from_catalog_data(&saved);
    let m = restored.iter().find(|e| e.id == "custom-m").unwrap();
    assert_eq!(m.context_tiers.len(), 2);
    assert_eq!(m.context_tiers[0].description, "Standard tier");
    assert_eq!(m.context_tiers[1].id, "extended");
    assert_eq!(m.context_tiers[1].tokens, 0);
    assert_eq!(m.context_tiers[1].description, "Future custom tier");
    assert_eq!(m.context_tokens(Some("extended")), Some(200_000));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_session_background_refresh_updates_all_concurrently_resumed_sessions() {
    struct CollectSessionUpdates(Mutex<Vec<(String, Value)>>);

    impl Handler for CollectSessionUpdates {
        fn on_notification(&self, method: &str, params: Value) {
            if method == "session/update"
                && let Some(sid) = params["sessionId"].as_str()
            {
                self.0.lock().push((sid.to_owned(), params["update"].clone()));
            }
        }

        fn on_request(&self, method: &str, _params: Value) -> Result<Value, (i64, String)> {
            Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}")))
        }
    }

    struct DelayedServer {
        models_calls: Mutex<usize>,
    }

    impl Handler for DelayedServer {
        fn on_notification(&self, _: &str, _: Value) {}

        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            match method {
                "connect" => Ok(json!({ "version": "1.0.124" })),
                "models.list" => {
                    *self.models_calls.lock() += 1;
                    std::thread::sleep(Duration::from_millis(80));
                    Ok(sample_models_list())
                }
                "models.listTokenPriceUnits" => Ok(sample_price_units()),
                "user.settings.get" => Ok(json!({ "settings": {} })),
                "commands.list" => Ok(json!({ "commands": [] })),
                "skills.discover" => Ok(json!({ "skills": [] })),
                "session.resume" => Ok(json!({ "sessionId": params["sessionId"] })),
                "session.model.getCurrent" => Ok(json!({
                    "modelId": "gpt-5.6-sol",
                    "reasoningEffort": "high",
                    "contextTier": "long_context",
                })),
                "session.getMessages" => Ok(json!({ "events": [] })),
                "session.usage.getMetrics" => Ok(json!({})),
                _ => Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}"))),
            }
        }
    }

    let cache = Arc::new(super::CatalogCache::default());
    let key = "test-cache-multi-session-refresh-key".to_owned();
    let stale_only = models::parse_catalog(
        &json!({
            "models": [{
                "id": "gemini-4-carbon",
                "name": "Gemini 4 Carbon",
                "supportedReasoningEfforts": ["low", "medium", "high"],
                "defaultReasoningEffort": "medium"
            }]
        }),
        None,
    );
    cache.insert_stale(key.clone(), Arc::new(stale_only));

    let server = Arc::new(DelayedServer { models_calls: Mutex::new(0) });
    let updates = Arc::new(CollectSessionUpdates(Mutex::new(Vec::new())));
    let srv_peer_slot = Arc::new(Mutex::new(None));
    let srv_peer_slot_c = srv_peer_slot.clone();
    let srv_clone = server.clone();
    let client =
        super::attach_with_context(updates.clone(), Vec::new(), Some(key.clone()), cache.clone(), move |events| {
            let (a, b) = tokio::io::duplex(1 << 16);
            let (ar, aw) = tokio::io::split(a);
            let (br, bw) = tokio::io::split(b);
            *srv_peer_slot_c.lock() = Some(Peer::connect_framed(br, bw, srv_clone, Framing::ContentLength));
            Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
        })
        .unwrap();

    let _: Value = client.request("initialize", json!({}), None).await.unwrap();
    let _: Value = client
        .request("session/load", json!({ "sessionId": "cop-stale-a", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();
    let _: Value = client
        .request("session/load", json!({ "sessionId": "cop-stale-b", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();

    let mut seen_a = false;
    let mut seen_b = false;
    for _ in 0..100 {
        {
            let list = updates.0.lock();
            seen_a = list.iter().any(|(sid, u)| sid == "cop-stale-a" && u["sessionUpdate"] == "config_option_update");
            seen_b = list.iter().any(|(sid, u)| sid == "cop-stale-b" && u["sessionUpdate"] == "config_option_update");
        }
        if seen_a && seen_b {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(seen_a, "first resumed session must receive config_option_update");
    assert!(seen_b, "second resumed session queued during refresh must also receive config_option_update");
    assert_eq!(*server.models_calls.lock(), 1, "both sessions must share a single background models.list call");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_session_with_stale_cache_returns_immediately_and_refreshes_in_background() {
    struct DelayedRefreshServer {
        models_calls: Mutex<usize>,
    }

    impl Handler for DelayedRefreshServer {
        fn on_notification(&self, _: &str, _: Value) {}

        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            match method {
                "connect" => Ok(json!({ "version": "1.0.124" })),
                "models.list" => {
                    *self.models_calls.lock() += 1;
                    std::thread::sleep(Duration::from_millis(80));
                    Ok(sample_models_list())
                }
                "models.listTokenPriceUnits" => Ok(sample_price_units()),
                "user.settings.get" => Ok(json!({ "settings": {} })),
                "commands.list" => Ok(json!({ "commands": [] })),
                "skills.discover" => Ok(json!({ "skills": [] })),
                "session.resume" => Ok(json!({ "sessionId": params["sessionId"] })),
                "session.model.getCurrent" => Ok(json!({
                    "modelId": "gpt-5.6-sol",
                    "reasoningEffort": "max",
                    "contextTier": "long_context",
                })),
                "session.getMessages" => Ok(json!({ "events": [] })),
                "session.usage.getMetrics" => Ok(json!({})),
                _ => Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}"))),
            }
        }
    }

    // Seed a stale catalog missing `gpt-5.6-sol` (simulating a cold-start `models.json` entry).
    let cache = Arc::new(super::CatalogCache::default());
    let key = "test-cache-stale-resume-key".to_owned();
    let stale_only = models::parse_catalog(
        &json!({
            "models": [{
                "id": "gemini-4-carbon",
                "name": "Gemini 4 Carbon",
                "supportedReasoningEfforts": ["low", "medium", "high"],
                "defaultReasoningEffort": "medium"
            }]
        }),
        None,
    );
    cache.insert_stale(key.clone(), Arc::new(stale_only));

    let server = Arc::new(DelayedRefreshServer { models_calls: Mutex::new(0) });
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let srv_peer_slot = Arc::new(Mutex::new(None));
    let srv_peer_slot_c = srv_peer_slot.clone();
    let srv_clone = server.clone();
    let client =
        super::attach_with_context(updates.clone(), Vec::new(), Some(key.clone()), cache.clone(), move |events| {
            let (a, b) = tokio::io::duplex(1 << 16);
            let (ar, aw) = tokio::io::split(a);
            let (br, bw) = tokio::io::split(b);
            *srv_peer_slot_c.lock() = Some(Peer::connect_framed(br, bw, srv_clone, Framing::ContentLength));
            Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
        })
        .unwrap();

    let _: Value = client.request("initialize", json!({}), None).await.unwrap();
    let started = std::time::Instant::now();
    let loaded: Value = client
        .request("session/load", json!({ "sessionId": "cop-stale-1", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(75),
        "session/load should not wait for delayed models.list refresh (took {elapsed:?})"
    );
    let initial_opts = config::options_of(&loaded);
    assert_eq!(initial_opts.iter().find(|o| o.id == "model").unwrap().current.as_deref(), Some("gpt-5.6-sol"));

    // Wait for the background refresh to publish `config_option_update` with the full catalog.
    let mut refreshed = None;
    for _ in 0..100 {
        refreshed = updates.0.lock().iter().find(|u| u["sessionUpdate"] == "config_option_update").cloned();
        if refreshed.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let refreshed = refreshed.expect("expected background config_option_update");
    let opts = config::options_of(&refreshed);
    assert_eq!(opts.iter().find(|o| o.id == "model").unwrap().current.as_deref(), Some("gpt-5.6-sol"));
    assert_eq!(opts.iter().find(|o| o.id == "reasoning_effort").unwrap().current.as_deref(), Some("max"));
    assert_eq!(opts.iter().find(|o| o.id == "context_tier").unwrap().current.as_deref(), Some("long_context"));
    assert_eq!(*server.models_calls.lock(), 1);
    assert!(cache.get(&key).is_some_and(|c| c.is_fresh()));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn discover_timeout_and_transient_network_errors_never_request_sticky_acp_fallback() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().unwrap();
    let make_script = |name: &str, body: &str| {
        let path = tmp.path().join(name);
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        crate::provider::ProviderSpec {
            id: "copilot".into(),
            name: "GitHub Copilot".into(),
            driver: Driver::Copilot,
            command: path.to_string_lossy().into_owned(),
            managed_cli: None,
            args: vec!["--headless".into(), "--no-auto-update".into(), "--stdio".into()],
            additional_args_len: 0,
            service: None,
            env: Vec::new(),
            login_hint: String::new(),
            source: crate::AgentSource::Builtin,
            base: None,
            icon: Default::default(),
        }
    };

    // 1. Handshake (`connect`) succeeds, then `models.list` stalls past timeout -> `AcpFallback::None`.
    let stalled_models = make_script(
        "copilot-stalled-models",
        r#"#!/usr/bin/env python3
import json, sys, time

def send(obj):
    data = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(f"Content-Length: {len(data)}\r\n\r\n".encode("ascii") + data)
    sys.stdout.buffer.flush()

while True:
    length = None
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            sys.exit(0)
        line = line.strip()
        if not line:
            break
        if line.lower().startswith(b"content-length:"):
            length = int(line.split(b":", 1)[1].strip())
    if length is None:
        continue
    msg = json.loads(sys.stdin.buffer.read(length).decode("utf-8"))
    if msg.get("method") == "connect":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"version": "1.0.124"}})
    elif msg.get("method") == "models.list":
        time.sleep(10)
"#,
    );
    let cache = Arc::new(super::CatalogCache::default());
    // Long enough for the script to start and answer `connect` on a busy machine (a full parallel
    // test run): a timeout during the handshake is case 2, not this one.
    let err =
        super::discover_with_timeout(stalled_models, tmp.path().to_path_buf(), cache.clone(), Duration::from_secs(3))
            .await
            .err()
            .expect("expected timeout");
    assert_eq!(err.acp_fallback, super::AcpFallback::None);

    // 2. Binary stalls before `connect` responds -> `AcpFallback::Once` (never `Sticky`).
    let stalled_handshake =
        make_script("copilot-stalled-handshake", "#!/usr/bin/env python3\nimport time\ntime.sleep(10)\n");
    let err = super::discover_with_timeout(
        stalled_handshake,
        tmp.path().to_path_buf(),
        cache.clone(),
        Duration::from_millis(500),
    )
    .await
    .err()
    .expect("expected timeout");
    assert_eq!(err.acp_fallback, super::AcpFallback::Once);

    // 3. Handshake succeeds, then `models.list` fails with ETIMEDOUT -> `AcpFallback::None`.
    let transient_net = make_script(
        "copilot-transient-net",
        r#"#!/usr/bin/env python3
import json, sys

def send(obj):
    data = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(f"Content-Length: {len(data)}\r\n\r\n".encode("ascii") + data)
    sys.stdout.buffer.flush()

while True:
    length = None
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            sys.exit(0)
        line = line.strip()
        if not line:
            break
        if line.lower().startswith(b"content-length:"):
            length = int(line.split(b":", 1)[1].strip())
    if length is None:
        continue
    msg = json.loads(sys.stdin.buffer.read(length).decode("utf-8"))
    if msg.get("method") == "connect":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"version": "1.0.124"}})
    elif msg.get("method") == "models.list":
        send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32603, "message": "network error: ETIMEDOUT"}})
"#,
    );
    let err = super::discover_with_timeout(transient_net, tmp.path().to_path_buf(), cache, Duration::from_secs(3))
        .await
        .err()
        .expect("expected transient network error");
    assert_eq!(err.acp_fallback, super::AcpFallback::None);
}

#[test]
fn copilot_task_subagents_get_a_card_with_their_task_answer_and_outcome() {
    use crate::conversation::Conversation;
    use crate::model::{AgentEntry, AgentSubagentStatus};
    let mut tr = EventTranslator::default();
    let mut conversation = Conversation::default();
    let mut apply = |tr: &mut EventTranslator, event: Value, now: f64| {
        for (session, update) in tr.translate("s1", &event, None).updates {
            conversation.apply(Some(session.as_str()), &update, now);
        }
    };
    let start = |call: &str, name: &str| {
        json!({ "type": "tool.execution_start", "data": { "toolName": "task", "toolCallId": call,
            "arguments": { "name": name, "description": "Find the parser", "prompt": "Look for it" } } })
    };
    apply(&mut tr, start("c1", "explore"), 1.0);
    apply(
        &mut tr,
        json!({ "type": "subagent.started", "data": { "toolCallId": "c1", "agentDisplayName": "Explore" } }),
        2.0,
    );
    apply(&mut tr, start("c2", "build"), 3.0);
    apply(
        &mut tr,
        json!({ "type": "tool.execution_complete", "data": { "toolCallId": "c1", "success": true,
            "result": { "content": "In parser.rs" } } }),
        4.0,
    );
    apply(
        &mut tr,
        json!({ "type": "subagent.failed", "data": { "toolCallId": "c2", "error": "model unavailable" } }),
        5.0,
    );

    let cards: Vec<_> = conversation
        .main
        .entries
        .iter()
        .filter_map(|e| match e {
            AgentEntry::Subagent { title, status, error, prompt, reply, .. } => {
                Some((title.clone(), *status, error.clone(), prompt.clone(), reply.clone()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        cards,
        vec![
            (
                Some("Explore".into()),
                AgentSubagentStatus::Done,
                None,
                Some("Look for it".into()),
                Some("In parser.rs".into())
            ),
            (
                Some("build".into()),
                AgentSubagentStatus::Failed,
                Some("model unavailable".into()),
                Some("Look for it".into()),
                None
            ),
        ]
    );
}

fn apply_copilot_event(
    tr: &mut EventTranslator,
    conversation: &mut crate::conversation::Conversation,
    event: Value,
    now: f64,
) {
    for (session, update) in tr.translate("s1", &event, None).updates {
        conversation.apply(Some(session.as_str()), &update, now);
    }
}

#[test]
fn copilot_subagent_events_route_to_their_card() {
    use crate::conversation::Conversation;
    use crate::model::{AgentEntry, AgentSubagentStatus, AgentToolStatus};
    let mut tr = EventTranslator::default();
    let mut conversation = Conversation::default();
    let mut apply = |tr: &mut EventTranslator, event: Value, now: f64| {
        apply_copilot_event(tr, &mut conversation, event, now);
    };
    apply(
        &mut tr,
        json!({ "type": "tool.execution_start", "data": { "toolName": "task", "toolCallId": "c1",
            "arguments": { "name": "explore", "description": "Find the parser", "prompt": "Look for it" } } }),
        1.0,
    );
    // The subagent's own events carry its agentId and the parent `task` call.
    apply(
        &mut tr,
        json!({ "type": "assistant.message_delta", "agentId": "a1",
            "data": { "parentToolCallId": "c1", "deltaContent": "Looking for parser.rs" } }),
        2.0,
    );
    apply(
        &mut tr,
        json!({ "type": "tool.execution_start", "agentId": "a1",
            "data": { "parentToolCallId": "c1", "toolName": "view", "toolCallId": "t1",
                "arguments": { "path": "/repo/parser.rs" } } }),
        3.0,
    );
    apply(
        &mut tr,
        json!({ "type": "tool.execution_complete", "agentId": "a1",
            "data": { "parentToolCallId": "c1", "toolCallId": "t1", "success": true,
                "result": { "content": "fn main() {}" } } }),
        4.0,
    );

    let main_content: Vec<String> = conversation
        .main
        .entries
        .iter()
        .filter_map(|e| match e {
            AgentEntry::Agent { text, .. } => Some(text.clone()),
            AgentEntry::Tool { title, .. } => Some(title.clone()),
            _ => None,
        })
        .collect();
    assert!(main_content.is_empty(), "child content leaked into the task timeline: {main_content:?}");

    let child = conversation.timeline(&Some("s1:task:c1".into())).expect("subagent card session");
    let tools: Vec<(String, AgentToolStatus)> = child
        .entries
        .iter()
        .filter_map(|e| match e {
            AgentEntry::Tool { title, status, .. } => Some((title.clone(), *status)),
            _ => None,
        })
        .collect();
    assert_eq!(tools, vec![("Read parser.rs".to_owned(), AgentToolStatus::Completed)]);
    assert!(
        child
            .entries
            .iter()
            .any(|e| matches!(e, AgentEntry::Agent { text, .. } if text.contains("Looking for parser.rs"))),
        "child message missing from its timeline: {:?}",
        child.entries
    );

    let links = conversation.agent_links(usize::MAX);
    assert!(
        links.iter().any(|l| l["sessionId"] == "s1:task:c1" && l["agentId"] == "a1"),
        "agent id not linked to the card: {links:?}"
    );
    let status = conversation.main.entries.iter().find_map(|e| match e {
        AgentEntry::Subagent { status, .. } => Some(*status),
        _ => None,
    });
    assert_eq!(status, Some(AgentSubagentStatus::Running));
}

#[test]
fn copilot_background_task_stays_running_until_subagent_completes() {
    use crate::conversation::Conversation;
    use crate::model::{AgentEntry, AgentSubagentStatus};
    let mut tr = EventTranslator::default();
    let mut conversation = Conversation::default();
    apply_copilot_event(
        &mut tr,
        &mut conversation,
        json!({ "type": "tool.execution_start", "data": { "toolName": "task", "toolCallId": "c1",
            "arguments": { "name": "explore", "description": "Find the parser", "prompt": "Look for it",
                "mode": "background" } } }),
        1.0,
    );
    // The launch tool call returns right away with the running agent's id.
    apply_copilot_event(
        &mut tr,
        &mut conversation,
        json!({ "type": "tool.execution_complete", "data": { "toolCallId": "c1", "success": true,
            "result": { "content": "Background agent started (agent_id: bg-1)" } } }),
        2.0,
    );
    let card = |conversation: &Conversation| {
        conversation.main.entries.iter().find_map(|e| match e {
            AgentEntry::Subagent { status, reply, .. } => Some((*status, reply.clone())),
            _ => None,
        })
    };
    assert_eq!(card(&conversation), Some((AgentSubagentStatus::Running, None)));

    // Child events without `parentToolCallId` still route by the linked agent id.
    apply_copilot_event(
        &mut tr,
        &mut conversation,
        json!({ "type": "tool.execution_start", "agentId": "bg-1",
            "data": { "toolName": "bash", "toolCallId": "b1", "arguments": { "command": "cargo test" } } }),
        3.0,
    );
    let child = conversation.timeline(&Some("s1:task:c1".into())).expect("subagent card session");
    assert!(
        child.entries.iter().any(|e| matches!(e, AgentEntry::Tool { title, .. } if title == "cargo test")),
        "child tool missing from its timeline: {:?}",
        child.entries
    );

    // `subagent.completed` ends the card with the subagent's answer.
    apply_copilot_event(
        &mut tr,
        &mut conversation,
        json!({ "type": "subagent.completed", "data": { "toolCallId": "c1",
            "result": { "content": "Found it in parser.rs" } } }),
        4.0,
    );
    assert_eq!(card(&conversation), Some((AgentSubagentStatus::Done, Some("Found it in parser.rs".into()))));

    // A repeated completion adds nothing.
    let duplicate = tr.translate(
        "s1",
        &json!({ "type": "subagent.completed", "data": { "toolCallId": "c1", "result": { "content": "Found it" } } }),
        None,
    );
    assert!(duplicate.updates.is_empty(), "{:?}", duplicate.updates);
}

#[test]
fn copilot_background_task_that_fails_to_launch_or_runs_again_still_ends() {
    use crate::conversation::Conversation;
    use crate::model::{AgentEntry, AgentSubagentStatus};
    let mut tr = EventTranslator::default();
    let mut conversation = Conversation::default();
    let mut at = 0.0;
    let mut after = |event: Value| {
        at += 1.0;
        apply_copilot_event(&mut tr, &mut conversation, event, at);
        let mut statuses = conversation.main.entries.iter().filter_map(|e| match e {
            AgentEntry::Subagent { status, .. } => Some(*status),
            _ => None,
        });
        statuses.next_back()
    };
    let launch = |id: &str| {
        json!({ "type": "tool.execution_start", "data": { "toolName": "task", "toolCallId": id,
            "arguments": { "name": "explore", "prompt": "Look for it", "mode": "background" } } })
    };
    after(launch("c1"));
    let failed = json!({ "type": "tool.execution_complete", "data": { "toolCallId": "c1", "success": false,
        "error": { "message": "Too many agents" } } });
    assert_eq!(after(failed), Some(AgentSubagentStatus::Failed));

    after(launch("c2"));
    let completed = json!({ "type": "subagent.completed", "data": { "toolCallId": "c2" } });
    assert_eq!(after(completed.clone()), Some(AgentSubagentStatus::Done));
    let started = json!({ "type": "subagent.started", "data": { "toolCallId": "c2" } });
    assert_eq!(after(started), Some(AgentSubagentStatus::Running));
    assert_eq!(after(completed), Some(AgentSubagentStatus::Done));
}

#[test]
fn copilot_coordination_tools_are_subagent_steps() {
    let mut tr = EventTranslator::default();
    let mut start = |id: &str, name: &str, args: Value| {
        tr.translate(
            "s1",
            &json!({ "type": "tool.execution_start",
                "data": { "toolName": name, "toolCallId": id, "arguments": args } }),
            None,
        )
        .updates
    };
    for (id, name, args, title) in [
        ("c1", "read_agent", json!({ "agent_id": "bg-1" }), "Read agent bg-1"),
        ("c2", "write_agent", json!({ "agent_id": "bg-1", "message": "wrap up" }), "Message agent bg-1"),
        ("c3", "list_agents", json!({}), "List agents"),
    ] {
        let updates = start(id, name, args);
        assert_eq!(updates[0].1["title"], title);
        assert_eq!(updates[0].1["kind"], "other");
        assert_eq!(updates[0].1["_meta"]["openidea"]["attribution"]["category"], "subagent");
    }
}

#[test]
fn native_copilot_passes_the_editor_context_block_as_text() {
    let (text, attachments, _) = build_prompt_payload(
        "s",
        &[
            json!({"type": "text", "text": "fix it"}),
            json!({"type": "text", "text": "<ide-context>\nThe user has a.rs open in the editor.\n</ide-context>",
                   "_meta": {"openidea": {"editorContext": true}}}),
        ],
    );
    assert_eq!(text, "fix it\n\n<ide-context>\nThe user has a.rs open in the editor.\n</ide-context>");
    assert!(attachments.is_empty());
}

#[test]
fn native_copilot_forwards_resource_blobs_as_blob_attachments() {
    let (text, attachments, _) = build_prompt_payload(
        "s",
        &[
            json!({"type": "text", "text": "summarize"}),
            json!({"type": "resource", "resource": {"uri": "file:///p/my%20spec.pdf", "mimeType": "application/pdf", "blob": "JVBERi0="}}),
        ],
    );
    assert_eq!(text, "summarize");
    assert_eq!(
        attachments,
        vec![json!({
            "type": "blob",
            "data": "JVBERi0=",
            "mimeType": "application/pdf",
            "displayName": "my spec.pdf",
        })]
    );
}

#[test]
fn autopilot_task_complete_emits_agent_message_instead_of_tool_call() {
    use crate::conversation::Conversation;
    use crate::model::AgentEntry;

    let mut tr = EventTranslator::default();
    let mut conversation = Conversation::default();
    let mut apply = |tr: &mut EventTranslator, event: Value, now: f64| {
        let translated = tr.translate("s1", &event, None);
        for (session, update) in translated.updates {
            conversation.apply(Some(session.as_str()), &update, now);
        }
        translated.terminal
    };

    // Initial progress note followed by a normal read tool call, then autopilot finishes via `task_complete`.
    apply(
        &mut tr,
        json!({ "type": "assistant.message", "data": { "messageId": "m1", "content": "Checking the dialog." } }),
        1.0,
    );
    apply(
        &mut tr,
        json!({ "type": "tool.execution_start", "data": { "toolCallId": "read-1", "toolName": "view", "arguments": { "path": "/tmp/a.rs" } } }),
        2.0,
    );
    apply(
        &mut tr,
        json!({ "type": "tool.execution_complete", "data": { "toolCallId": "read-1", "success": true, "result": { "content": "fn main() {}" } } }),
        3.0,
    );
    apply(&mut tr, json!({ "type": "assistant.reasoning_delta", "data": { "deltaContent": "Ready to answer." } }), 4.0);
    apply(
        &mut tr,
        json!({ "type": "assistant.message", "data": { "messageId": "m2", "content": "", "toolRequests": [{ "name": "task_complete" }] } }),
        5.0,
    );
    apply(
        &mut tr,
        json!({
            "type": "tool.execution_start",
            "data": { "toolCallId": "tc-1", "toolName": "task_complete", "arguments": { "summary": "### Recommendation\nUse a Markdown editor tab." } }
        }),
        6.0,
    );
    apply(
        &mut tr,
        json!({
            "type": "tool.execution_complete",
            "data": { "toolCallId": "tc-1", "success": true, "result": { "content": "### Recommendation\nUse a Markdown editor tab." } }
        }),
        7.0,
    );
    apply(
        &mut tr,
        json!({
            "type": "session.task_complete",
            "data": { "summary": "### Recommendation\nUse a Markdown editor tab.", "success": true }
        }),
        8.0,
    );
    let terminal =
        apply(&mut tr, json!({ "type": "session.autopilot_stopped", "data": { "reason": "task_complete" } }), 9.0);
    assert_eq!(terminal, Some(translate::TurnTerminal::Idle { aborted: false }));

    // No `task_complete` tool entry should be created; only the real `view` tool exists.
    let tool_titles: Vec<&str> = conversation
        .main
        .entries
        .iter()
        .filter_map(|e| match e {
            AgentEntry::Tool { title, .. } => Some(title.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(tool_titles, vec!["Read a.rs"]);

    // The final entry must be the assistant's completion summary.
    assert!(
        matches!(
            conversation.main.entries.last(),
            Some(AgentEntry::Agent { text, sent_ms: Some(_) })
                if text == "### Recommendation\nUse a Markdown editor tab."
        ),
        "{:?}",
        conversation.main.entries.last()
    );
}

#[test]
fn autopilot_task_complete_handles_outcomes_fallbacks_non_autopilot_and_dedup() {
    // 1. Reviewer rejects (`outcome: "continue"`) -> nothing emitted.
    let mut tr = EventTranslator::default();
    assert!(
        tr.translate(
            "s1",
            &json!({ "type": "tool.execution_start", "data": { "toolCallId": "tc-1", "toolName": "task_complete", "arguments": { "summary": "Premature" } } }),
            None,
        )
        .updates
        .is_empty()
    );
    assert!(
        tr.translate(
            "s1",
            &json!({ "type": "tool.execution_complete", "data": { "toolCallId": "tc-1", "success": true, "result": { "content": "Premature" } } }),
            None,
        )
        .updates
        .is_empty()
    );
    assert!(
        tr.translate(
            "s1",
            &json!({ "type": "session.task_complete", "data": { "summary": "Premature", "success": false, "outcome": "continue" } }),
            None,
        )
        .updates
        .is_empty()
    );

    // 2. Legacy rejected event (`success: false`, no `outcome`) -> nothing emitted.
    assert!(
        tr.translate(
            "s1",
            &json!({ "type": "session.task_complete", "data": { "summary": "Rejected", "success": false } }),
            None,
        )
        .updates
        .is_empty()
    );

    // 3. `outcome: "blocked"` emits summary (or falls back to `reason` when summary is empty).
    let blocked = tr.translate(
        "s1",
        &json!({ "type": "session.task_complete", "data": { "summary": "Waiting for approval.", "success": false, "outcome": "blocked" } }),
        None,
    );
    assert_eq!(blocked.updates.len(), 1);
    assert_eq!(blocked.updates[0].1["sessionUpdate"], "agent_message_chunk");
    assert_eq!(blocked.updates[0].1["content"]["text"], "Waiting for approval.");

    tr.reset_turn();
    let blocked_reason = tr.translate(
        "s1",
        &json!({ "type": "session.task_complete", "data": { "reason": "Blocked on shell permission.", "success": false, "outcome": "blocked" } }),
        None,
    );
    assert_eq!(blocked_reason.updates.len(), 1);
    assert_eq!(blocked_reason.updates[0].1["content"]["text"], "Blocked on shell permission.");

    // 4. `session.task_complete` without inline `summary` falls back to the preceding tool call's `arguments.summary`.
    tr.reset_turn();
    tr.translate(
        "s1",
        &json!({ "type": "tool.execution_start", "data": { "toolCallId": "tc-2", "toolName": "task_complete", "arguments": { "summary": "Full fallback summary." } } }),
        None,
    );
    tr.translate(
        "s1",
        &json!({ "type": "tool.execution_complete", "data": { "toolCallId": "tc-2", "success": true, "result": { "content": "Output too large" } } }),
        None,
    );
    let fallback = tr.translate(
        "s1",
        &json!({ "type": "session.task_complete", "data": { "success": true, "outcome": "completed" } }),
        None,
    );
    assert_eq!(fallback.updates.len(), 1);
    assert_eq!(fallback.updates[0].1["content"]["text"], "Full fallback summary.");

    // 5. Non-autopilot spurious `task_complete` (no `session.task_complete`) emits nothing.
    tr.reset_turn();
    assert!(
        tr.translate(
            "s1",
            &json!({ "type": "tool.execution_start", "data": { "toolCallId": "tc-3", "toolName": "task_complete", "arguments": { "summary": "Wrong mode" } } }),
            None,
        )
        .updates
        .is_empty()
    );
    assert!(
        tr.translate(
            "s1",
            &json!({ "type": "tool.execution_complete", "data": { "toolCallId": "tc-3", "success": true, "result": { "content": "This tool is not applicable in the current mode. Continue working." } } }),
            None,
        )
        .updates
        .is_empty()
    );

    // 6. Deduplicates verbatim tail text and separates distinct tail text with a blank line.
    tr.reset_turn();
    tr.translate(
        "s1",
        &json!({ "type": "assistant.message_delta", "data": { "messageId": "m-dup", "deltaContent": "All done." } }),
        None,
    );
    assert!(
        tr.translate(
            "s1",
            &json!({ "type": "session.task_complete", "data": { "summary": "All done.", "success": true } }),
            None,
        )
        .updates
        .is_empty()
    );

    tr.reset_turn();
    tr.translate(
        "s1",
        &json!({ "type": "assistant.message_delta", "data": { "messageId": "m-sep", "deltaContent": "Wrapping up." } }),
        None,
    );
    let separated = tr.translate(
        "s1",
        &json!({ "type": "session.task_complete", "data": { "summary": "Final summary.", "success": true } }),
        None,
    );
    assert_eq!(separated.updates.len(), 1);
    assert_eq!(separated.updates[0].1["content"]["text"], "\n\nFinal summary.");
}

#[test]
fn autopilot_task_complete_replays_cleanly_in_session_history() {
    use crate::conversation::Conversation;
    use crate::model::AgentEntry;

    let mut tr = EventTranslator::default();
    let mut conversation = Conversation::default();
    let history = [
        json!({ "type": "user.message", "data": { "content": "Recommend a UX" } }),
        json!({
            "type": "assistant.message",
            "data": {
                "messageId": "m1",
                "reasoningText": "Weighing options.",
                "content": "",
                "toolRequests": [{ "toolCallId": "tc-h1", "name": "task_complete" }]
            }
        }),
        json!({
            "type": "tool.execution_start",
            "data": { "toolCallId": "tc-h1", "toolName": "task_complete", "arguments": { "summary": "Use a hybrid editor." } }
        }),
        json!({
            "type": "tool.execution_complete",
            "data": { "toolCallId": "tc-h1", "success": true, "result": { "content": "Use a hybrid editor." } }
        }),
        json!({
            "type": "session.task_complete",
            "data": { "summary": "Use a hybrid editor.", "success": true }
        }),
    ];
    for (idx, event) in history.iter().enumerate() {
        for (session, update) in tr.translate_history("s1", event, None).updates {
            conversation.apply(Some(session.as_str()), &update, idx as f64);
        }
    }

    assert!(!conversation.main.entries.iter().any(|e| matches!(e, AgentEntry::Tool { .. })));
    assert!(
        conversation
            .main
            .entries
            .iter()
            .any(|e| matches!(e, AgentEntry::Thought { text, .. } if text == "Weighing options."))
    );
    assert!(
        matches!(
            conversation.main.entries.last(),
            Some(AgentEntry::Agent { text, sent_ms: Some(_) }) if text == "Use a hybrid editor."
        ),
        "{:?}",
        conversation.main.entries.last()
    );
}

#[test]
fn autopilot_task_complete_deduplicates_the_last_message_after_progress() {
    for streamed in [false, true] {
        let mut tr = EventTranslator::default();
        tr.translate(
            "s",
            &json!({"type":"assistant.message","data":{"messageId":"p","content":"Checking.\n\n"}}),
            None,
        );
        tr.translate("s", &json!({"type":"assistant.turn_start","data":{}}), None);
        if streamed {
            for delta in ["All ", "done."] {
                tr.translate(
                    "s",
                    &json!({"type":"assistant.message_delta","data":{"messageId":"final","deltaContent":delta}}),
                    None,
                );
            }
        }
        tr.translate(
            "s",
            &json!({"type":"assistant.message","data":{"messageId":"final","content":"All done."}}),
            None,
        );
        let done = tr.translate(
            "s",
            &json!({"type":"session.task_complete","data":{"outcome":"completed","summary":"All done."}}),
            None,
        );
        assert!(done.updates.is_empty(), "{:?}", done.updates);
    }
}

#[test]
fn task_complete_named_mcp_tool_keeps_its_timeline_entry() {
    let mut tr = EventTranslator::default();
    let start = tr.translate(
        "s",
        &json!({"type":"tool.execution_start","data":{
            "toolCallId":"ext","toolName":"task_complete","mcpServerName":"tracker","mcpToolName":"task_complete"
        }}),
        None,
    );
    assert_eq!(start.updates.len(), 1);
    assert_eq!(start.updates[0].1["sessionUpdate"], "tool_call");
    let end =
        tr.translate("s", &json!({"type":"tool.execution_complete","data":{"toolCallId":"ext","success":true}}), None);
    assert_eq!(end.updates[0].1["sessionUpdate"], "tool_call_update");
}

#[test]
fn usage_limits_read_remaining_and_iso_reset() {
    let data = json!({"premium_interactions":{"remainingPercentage":73,"resetDate":"2026-01-01T00:00:00Z"}});
    let limits = crate::config::limits_of(&translate::quota_limits(Some(&data)).unwrap());
    assert_eq!(limits[0].used_percent, 27.);
    assert_eq!(limits[0].resets_ms, Some(1767225600000.));
}

#[test]
fn title_helpers_filter_prompt_echoes_and_clean_generated_titles() {
    let prompt = "first line of request\n\n[Image #1: sess-abc.png]\nsecond line";
    assert!(translate::is_prompt_echo(prompt, prompt));
    assert!(translate::is_prompt_echo(&prompt.replace('\n', "\r\n"), prompt));
    let long_prompt = format!("{} tail", "word ".repeat(120));
    let truncated = format!("{}...", &long_prompt[..500]);
    assert!(translate::is_prompt_echo(&truncated, &long_prompt));
    assert!(translate::is_prompt_echo(&format!("{}…", &long_prompt[..500]), &long_prompt));
    assert!(!translate::is_prompt_echo("OpenIDEA task naming parity", prompt));
    assert!(!translate::is_prompt_echo("first line", prompt));
    assert!(!translate::is_prompt_echo("", prompt));

    assert_eq!(translate::sanitize_title("  Fix\n  notification\ticon  ").as_deref(), Some("Fix notification icon"));
    assert_eq!(translate::sanitize_title("   \n  "), None);

    assert_eq!(
        translate::generated_title("Title: \"OpenIDEA task naming parity.\"\nExtra explanation").as_deref(),
        Some("OpenIDEA task naming parity")
    );
    assert_eq!(translate::generated_title("**Git Log 分支切换问题。**").as_deref(), Some("Git Log 分支切换问题"));
    assert_eq!(translate::generated_title("I'm sorry, I can't assist with that."), None);

    assert_eq!(
        translate::preferred_utility_model(&json!({
            "models": [
                { "id": "gemini-4-carbon" },
                { "id": "gpt-4o-mini", "utility": true },
                { "id": "gpt-5.4-nano", "utility": true, "supportedReasoningEfforts": ["none", "low", "medium"] }
            ]
        })),
        Some(translate::UtilityModel { id: "gpt-4o-mini".into(), reasoning_effort: None })
    );
    assert_eq!(
        translate::preferred_utility_model(&json!({
            "models": [
                { "id": "gpt-5.4-nano", "utility": true, "supportedReasoningEfforts": ["none", "low", "medium"] }
            ]
        })),
        Some(translate::UtilityModel { id: "gpt-5.4-nano".into(), reasoning_effort: Some("none".into()) })
    );
    assert_eq!(translate::preferred_utility_model(&sample_models_list()), None);

    assert!(translate::title_source("", "", &["parser.rs".into()]).is_none());
    let with_files = translate::title_source("fix crash", "Fixed null check", &["parser.rs".into()]).unwrap();
    assert!(with_files.contains("fix crash"));
    assert!(with_files.contains("Attached files: parser.rs"));
    assert!(with_files.contains("Assistant reply:\nFixed null check"));
    let long_user = "Investigate why session titles are not summarized in Copilot headless mode";
    let without_reply = translate::title_source(long_user, "Should be omitted", &[]).unwrap();
    assert!(without_reply.contains(long_user));
    assert!(!without_reply.contains("Assistant reply:"));
}

struct TitleFakeCopilotServer {
    peer: OnceLock<Peer>,
    calls: Mutex<Vec<(String, Value)>>,
    utility_reply: Mutex<String>,
    fail_next_utility: std::sync::atomic::AtomicBool,
    emit_echo_title: std::sync::atomic::AtomicBool,
    emit_external_title: Mutex<Option<String>>,
    workspace_path: Mutex<Option<String>>,
    history_prompt: Mutex<Option<String>>,
    next_id: std::sync::atomic::AtomicUsize,
}

impl TitleFakeCopilotServer {
    fn new(utility_reply: &str) -> Arc<Self> {
        Arc::new(Self {
            peer: OnceLock::new(),
            calls: Mutex::new(Vec::new()),
            utility_reply: Mutex::new(utility_reply.to_owned()),
            fail_next_utility: std::sync::atomic::AtomicBool::new(false),
            emit_echo_title: std::sync::atomic::AtomicBool::new(true),
            emit_external_title: Mutex::new(None),
            workspace_path: Mutex::new(None),
            history_prompt: Mutex::new(None),
            next_id: std::sync::atomic::AtomicUsize::new(1),
        })
    }
}

impl Handler for TitleFakeCopilotServer {
    fn on_notification(&self, _method: &str, _params: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.calls.lock().push((method.to_owned(), params.clone()));
        match method {
            "connect" => Ok(json!({ "ok": true, "protocolVersion": 3, "version": "1.0.127" })),
            "models.list" => {
                let mut list = sample_models_list();
                if params.get("includeUtilityModels").and_then(Value::as_bool) == Some(true)
                    && let Some(models) = list.get_mut("models").and_then(Value::as_array_mut)
                {
                    models.push(json!({ "id": "gpt-4o-mini", "name": "GPT-4o mini", "utility": true }));
                }
                Ok(list)
            }
            "models.listTokenPriceUnits" => Ok(sample_price_units()),
            "user.settings.get" => Ok(json!({ "settings": { "model": "gemini-4-carbon" } })),
            "commands.list" => Ok(json!({ "commands": [] })),
            "skills.discover" => Ok(json!({ "skills": [] })),
            "mcp.discover" => Ok(json!({ "servers": [{ "name": "local-mcp" }] })),
            "session.create" => {
                let n = self.next_id.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let sid = if params.get("model").and_then(Value::as_str) == Some("gpt-4o-mini") {
                    format!("util-sess-{n}")
                } else {
                    format!("main-sess-{n}")
                };
                Ok(json!({ "sessionId": sid }))
            }
            "session.resume" => {
                let mut res = json!({ "sessionId": params["sessionId"] });
                if let Some(ws) = self.workspace_path.lock().clone() {
                    res["workspacePath"] = json!(ws);
                }
                Ok(res)
            }
            "session.getMessages" => {
                let events = match self.history_prompt.lock().clone() {
                    Some(prompt) => vec![json!({ "type": "user.message", "data": { "content": prompt } })],
                    None => Vec::new(),
                };
                Ok(json!({ "events": events }))
            }
            "session.model.getCurrent" => Ok(json!({ "modelId": "gemini-4-carbon" })),
            "session.usage.getMetrics" => Ok(json!({})),
            "session.name.set" => {
                if let Some(peer) = self.peer.get().cloned()
                    && let (Some(sid), Some(name)) =
                        (params.get("sessionId").and_then(Value::as_str), params.get("name").and_then(Value::as_str))
                {
                    let _ = peer.notify(
                        "session.event",
                        copilot_event(
                            sid,
                            json!({ "type": "session.title_changed", "data": { "title": name }, "ephemeral": true }),
                        ),
                    );
                }
                Ok(Value::Null)
            }
            "session.detach" | "session.delete" | "session.abort" => Ok(json!({ "success": true })),
            "session.send" => {
                if let Some(peer) = self.peer.get().cloned() {
                    let sid = params["sessionId"].as_str().unwrap_or_default().to_owned();
                    let prompt = params["prompt"].as_str().unwrap_or_default().to_owned();
                    if sid.starts_with("util-sess-") {
                        let fail = self.fail_next_utility.swap(false, std::sync::atomic::Ordering::Relaxed);
                        let reply = self.utility_reply.lock().clone();
                        std::thread::spawn(move || {
                            if fail {
                                let _ = peer.notify(
                                    "session.event",
                                    copilot_event(
                                        &sid,
                                        json!({ "type": "session.error", "data": { "message": "temporary error" } }),
                                    ),
                                );
                                return;
                            }
                            let _ = peer.notify(
                                "session.event",
                                copilot_event(
                                    &sid,
                                    json!({
                                        "type": "assistant.message_delta",
                                        "data": { "messageId": "um1", "deltaContent": reply }
                                    }),
                                ),
                            );
                            let _ = peer.notify(
                                "session.event",
                                copilot_event(
                                    &sid,
                                    json!({ "type": "session.idle", "data": { "mode": "interactive" } }),
                                ),
                            );
                        });
                    } else {
                        let emit_echo = self.emit_echo_title.load(std::sync::atomic::Ordering::Relaxed);
                        let external_title = self.emit_external_title.lock().take();
                        std::thread::spawn(move || {
                            if emit_echo && !prompt.trim().is_empty() {
                                let _ = peer.notify(
                                    "session.event",
                                    copilot_event(
                                        &sid,
                                        json!({
                                            "type": "session.title_changed",
                                            "data": { "title": prompt },
                                            "ephemeral": true
                                        }),
                                    ),
                                );
                            }
                            if let Some(ext) = external_title {
                                // Subagent title_changed must be ignored; main-session title_changed wins.
                                let _ = peer.notify(
                                    "session.event",
                                    copilot_event(
                                        &sid,
                                        json!({
                                            "type": "session.title_changed",
                                            "agentId": "sub-1",
                                            "data": { "title": "Subagent Noise" }
                                        }),
                                    ),
                                );
                                let _ = peer.notify(
                                    "session.event",
                                    copilot_event(
                                        &sid,
                                        json!({
                                            "type": "session.title_changed",
                                            "data": { "title": ext }
                                        }),
                                    ),
                                );
                            }
                            let _ = peer.notify(
                                "session.event",
                                copilot_event(
                                    &sid,
                                    json!({ "type": "assistant.turn_start", "data": { "turnId": "t1" } }),
                                ),
                            );
                            let _ = peer.notify(
                                "session.event",
                                copilot_event(
                                    &sid,
                                    json!({
                                        "type": "assistant.message_delta",
                                        "data": { "messageId": "m1", "deltaContent": "Main reply about notification icon." }
                                    }),
                                ),
                            );
                            let _ = peer.notify(
                                "session.event",
                                copilot_event(
                                    &sid,
                                    json!({ "type": "session.idle", "data": { "mode": "interactive" } }),
                                ),
                            );
                        });
                    }
                }
                Ok(json!({ "messageId": "msg-1" }))
            }
            _ => Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}"))),
        }
    }
}

fn attach_title_fake(server: &Arc<TitleFakeCopilotServer>, updates: &Arc<CollectUpdates>) -> Peer {
    let srv = server.clone();
    attach(updates.clone(), move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, srv.clone(), Framing::ContentLength);
        let _ = srv.peer.set(srv_peer);
        Ok(Peer::connect_framed(ar, aw, events, Framing::ContentLength))
    })
    .unwrap()
}

async fn wait_for_condition(desc: &str, mut cond: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while !cond() {
        assert!(std::time::Instant::now() < deadline, "timed out waiting for: {desc}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unnamed_session_ignores_raw_prompt_echo_and_generates_title_via_utility_model() {
    let server = TitleFakeCopilotServer::new("\"OpenIDEA task naming parity.\"");
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let client = attach_title_fake(&server, &updates);

    let _: Value = client.request("initialize", json!({ "protocolVersion": 1 }), None).await.unwrap();
    let new_res: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();
    let sid = new_res["sessionId"].as_str().unwrap().to_owned();

    let raw_prompt = "vscode's agent feature will automatically name a task by summarizing the first paragraph.\ndo we have parity in openidea?";
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": raw_prompt }] }),
            None,
        )
        .await
        .unwrap();

    wait_for_condition("utility session deleted and session_info_update delivered", || {
        let has_delete = server.calls.lock().iter().any(|(m, p)| {
            m == "session.delete" && p["sessionId"].as_str().is_some_and(|s| s.starts_with("util-sess-"))
        });
        let has_title = updates
            .0
            .lock()
            .iter()
            .any(|u| u["sessionUpdate"] == "session_info_update" && u["title"] == "OpenIDEA task naming parity");
        has_delete && has_title
    })
    .await;

    // A second turn must not trigger another title generation.
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": "follow up" }] }),
            None,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let info_updates: Vec<Value> =
        updates.0.lock().iter().filter(|u| u["sessionUpdate"] == "session_info_update").cloned().collect();
    assert_eq!(info_updates.len(), 1, "expected exactly one generated title update, got: {info_updates:?}");
    assert_eq!(info_updates[0]["title"], "OpenIDEA task naming parity");

    // Utility session output must never leak to the client's agent message stream.
    let chunks: String = updates
        .0
        .lock()
        .iter()
        .filter(|u| u["sessionUpdate"] == "agent_message_chunk")
        .filter_map(|u| u.pointer("/content/text").and_then(Value::as_str))
        .collect();
    assert!(!chunks.contains("OpenIDEA task naming parity"), "utility reply leaked into chat: {chunks}");

    let calls = server.calls.lock();
    let util_creates: Vec<&Value> =
        calls.iter().filter(|(m, p)| m == "session.create" && p["model"] == "gpt-4o-mini").map(|(_, p)| p).collect();
    assert_eq!(util_creates.len(), 1, "expected exactly one utility session across two turns");
    assert_eq!(util_creates[0]["availableTools"], json!([]));
    assert_eq!(util_creates[0]["enableConfigDiscovery"], json!(false));
    assert_eq!(util_creates[0]["infiniteSessions"]["enabled"], json!(false));
    assert_eq!(util_creates[0]["skipCustomInstructions"], json!(true));
    assert_eq!(util_creates[0]["enableHostHooks"], json!(false));
    assert_eq!(util_creates[0]["enableRepositoryHooks"], json!(false));
    let disabled_mcp = util_creates[0]["disabledMcpServers"].as_array().unwrap();
    assert!(disabled_mcp.contains(&json!("github-mcp-server")));
    assert!(disabled_mcp.contains(&json!("local-mcp")));

    assert!(calls.iter().any(|(m, p)| {
        m == "session.name.set" && p["sessionId"] == sid && p["name"] == "OpenIDEA task naming parity"
    }));
    assert!(calls.iter().any(|(m, p)| {
        m == "session.detach" && p["sessionId"].as_str().is_some_and(|s| s.starts_with("util-sess-"))
    }));
    assert!(calls.iter().any(|(m, p)| {
        m == "session.delete" && p["sessionId"].as_str().is_some_and(|s| s.starts_with("util-sess-"))
    }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ephemeral_session_skips_automatic_title_generation() {
    let server = TitleFakeCopilotServer::new("Should Not Run");
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let client = attach_title_fake(&server, &updates);

    let _: Value = client.request("initialize", json!({ "protocolVersion": 1 }), None).await.unwrap();
    let new_res: Value = client
        .request(
            "session/new",
            json!({ "cwd": "/tmp", "mcpServers": [], "_meta": { "openidea": { "ephemeral": true } } }),
            None,
        )
        .await
        .unwrap();
    let sid = new_res["sessionId"].as_str().unwrap().to_owned();
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": "Rewrite prompt" }] }),
            None,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let calls = server.calls.lock();
    assert!(!calls.iter().any(|(m, p)| m == "models.list" && p["includeUtilityModels"] == json!(true)));
    assert!(!calls.iter().any(|(m, p)| m == "session.create" && p["model"] == "gpt-4o-mini"));
    assert!(!updates.0.lock().iter().any(|u| u["sessionUpdate"] == "session_info_update"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_echo_title_changed_is_sanitized_and_skips_regeneration() {
    let server = TitleFakeCopilotServer::new("Generated Fallback");
    *server.emit_external_title.lock() = Some("  Custom\n  Title  ".into());
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let client = attach_title_fake(&server, &updates);

    let _: Value = client.request("initialize", json!({ "protocolVersion": 1 }), None).await.unwrap();
    let new_res: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();
    let sid = new_res["sessionId"].as_str().unwrap().to_owned();
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": "Hello\nworld" }] }),
            None,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let info_updates: Vec<Value> =
        updates.0.lock().iter().filter(|u| u["sessionUpdate"] == "session_info_update").cloned().collect();
    assert_eq!(info_updates.len(), 1, "{info_updates:?}");
    assert_eq!(info_updates[0]["title"], "Custom Title");
    assert!(!server.calls.lock().iter().any(|(m, p)| m == "session.create" && p["model"] == "gpt-4o-mini"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn image_only_prompt_titles_from_assistant_reply_after_turn_completes() {
    let server = TitleFakeCopilotServer::new("Notification icon layout");
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let client = attach_title_fake(&server, &updates);

    let _: Value = client.request("initialize", json!({ "protocolVersion": 1 }), None).await.unwrap();
    let new_res: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();
    let sid = new_res["sessionId"].as_str().unwrap().to_owned();
    let _: Value = client.request("session/prompt", json!({ "sessionId": sid, "prompt": [] }), None).await.unwrap();

    wait_for_condition("image-only session titled from assistant reply", || {
        updates
            .0
            .lock()
            .iter()
            .any(|u| u["sessionUpdate"] == "session_info_update" && u["title"] == "Notification icon layout")
    })
    .await;

    let calls = server.calls.lock();
    let (_, util_send) = calls
        .iter()
        .find(|(m, p)| m == "session.send" && p["sessionId"].as_str().is_some_and(|s| s.starts_with("util-sess-")))
        .unwrap();
    assert!(util_send["prompt"].as_str().unwrap().contains("Main reply about notification icon."));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resumed_session_respects_workspace_yaml_user_named_state() {
    let tmp = tempfile::tempdir().unwrap();
    let named_dir = tmp.path().join("named");
    let unnamed_dir = tmp.path().join("unnamed");
    std::fs::create_dir_all(&named_dir).unwrap();
    std::fs::create_dir_all(&unnamed_dir).unwrap();
    std::fs::write(
        named_dir.join("workspace.yaml"),
        "id: s-named\nclient_name: openidea\nname: Existing Title\nuser_named: true\n",
    )
    .unwrap();
    std::fs::write(
        unnamed_dir.join("workspace.yaml"),
        "id: s-unnamed\nclient_name: openidea\nname: |-\n  raw prompt\nuser_named: false\n",
    )
    .unwrap();

    let server = TitleFakeCopilotServer::new("Summarized old session");
    *server.history_prompt.lock() = Some("Investigate original first prompt in session".into());
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let client = attach_title_fake(&server, &updates);

    let _: Value = client.request("initialize", json!({ "protocolVersion": 1 }), None).await.unwrap();

    // 1. Already-named session must not regenerate a title on follow-up turns.
    *server.workspace_path.lock() = Some(named_dir.to_string_lossy().into_owned());
    let _: Value = client
        .request("session/load", json!({ "sessionId": "s-named", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": "s-named", "prompt": [{ "type": "text", "text": "more" }] }),
            None,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!server.calls.lock().iter().any(|(m, p)| m == "session.create" && p["model"] == "gpt-4o-mini"));

    // 2. Previously untitled OpenIDEA session generates a title from its original first prompt.
    *server.workspace_path.lock() = Some(unnamed_dir.to_string_lossy().into_owned());
    let _: Value = client
        .request("session/load", json!({ "sessionId": "s-unnamed", "cwd": "/tmp", "mcpServers": [] }), None)
        .await
        .unwrap();
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": "s-unnamed", "prompt": [{ "type": "text", "text": "yes" }] }),
            None,
        )
        .await
        .unwrap();

    wait_for_condition("untitled resumed session generated title", || {
        updates
            .0
            .lock()
            .iter()
            .any(|u| u["sessionUpdate"] == "session_info_update" && u["title"] == "Summarized old session")
    })
    .await;

    let calls = server.calls.lock();
    let (_, util_send) = calls
        .iter()
        .find(|(m, p)| m == "session.send" && p["sessionId"].as_str().is_some_and(|s| s.starts_with("util-sess-")))
        .unwrap();
    assert!(util_send["prompt"].as_str().unwrap().contains("Investigate original first prompt in session"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_utility_title_generation_cleans_up_and_retries_on_next_turn() {
    let server = TitleFakeCopilotServer::new("Retry succeeded title");
    server.fail_next_utility.store(true, std::sync::atomic::Ordering::Relaxed);
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let client = attach_title_fake(&server, &updates);

    let _: Value = client.request("initialize", json!({ "protocolVersion": 1 }), None).await.unwrap();
    let new_res: Value = client.request("session/new", json!({ "cwd": "/tmp", "mcpServers": [] }), None).await.unwrap();
    let sid = new_res["sessionId"].as_str().unwrap().to_owned();

    // Turn 1: utility session errors out, must still detach+delete and emit no title update.
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": "Fix flaky build" }] }),
            None,
        )
        .await
        .unwrap();
    wait_for_condition("failed utility session deleted", || {
        server
            .calls
            .lock()
            .iter()
            .any(|(m, p)| m == "session.delete" && p["sessionId"].as_str().is_some_and(|s| s.starts_with("util-sess-")))
    })
    .await;
    assert!(!updates.0.lock().iter().any(|u| u["sessionUpdate"] == "session_info_update"));

    // Turn 2: retries naming and succeeds.
    let _: Value = client
        .request(
            "session/prompt",
            json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": "try again" }] }),
            None,
        )
        .await
        .unwrap();
    wait_for_condition("second turn succeeded in naming session", || {
        updates
            .0
            .lock()
            .iter()
            .any(|u| u["sessionUpdate"] == "session_info_update" && u["title"] == "Retry succeeded title")
    })
    .await;

    let deleted_util_sessions = server
        .calls
        .lock()
        .iter()
        .filter(|(m, p)| m == "session.delete" && p["sessionId"].as_str().is_some_and(|s| s.starts_with("util-sess-")))
        .count();
    assert_eq!(deleted_util_sessions, 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shim_exposes_child_pid_and_clears_it_on_exit() {
    let server = TitleFakeCopilotServer::new("Test");
    let updates = Arc::new(CollectUpdates(Mutex::new(Vec::new())));
    let srv = server.clone();
    let client = attach(updates, move |events| {
        let (a, b) = tokio::io::duplex(1 << 16);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let srv_peer = Peer::connect_framed(br, bw, srv.clone(), Framing::ContentLength);
        let _ = srv.peer.set(srv_peer);
        Ok(Peer::connect_framed_with_pid(
            ar,
            aw,
            events,
            Framing::ContentLength,
            Arc::new(std::sync::atomic::AtomicU32::new(9876)),
        ))
    })
    .unwrap();
    assert_eq!(client.pid(), Some(9876));
    server.peer.get().unwrap().kill();
    wait_for_condition("shim clears pid on child exit", || client.pid().is_none()).await;
}
