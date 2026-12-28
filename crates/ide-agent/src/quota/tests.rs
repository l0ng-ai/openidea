use super::{Source, account::Api, parse};
use crate::{AgentLimit, AgentSource, provider::builtin_spec};
use serde_json::{Value, json};

fn limits(report: Option<Value>) -> Vec<AgentLimit> {
    let result = report.expect("missing report");
    assert!(!result.to_string().contains("private"));
    crate::config::limits_of(&result)
}

#[test]
fn restricts_lookup_to_the_serving_agent_and_exact_origins() {
    for id in
        ["antigravity-acp", "opencode", "hermes", "omp", "jcode", "cursor", "gemini", "kimi", "claude-acp", "codex-acp"]
    {
        let spec = builtin_spec(id).unwrap();
        assert!(Source::for_session(spec.clone(), true).is_none());
        assert!(matches!(Source::for_session(spec, false), Some(Source::Agent(_))), "{id}");
    }
    assert!(Source::for_session(builtin_spec("goose").unwrap(), false).is_none());
    assert!(matches!(Source::for_session(builtin_spec("codex").unwrap(), true), Some(Source::Native)));
    for url in [
        "http://api.z.ai",
        "https://api.z.ai.example.org",
        "https://api.z.ai@proxy.test",
        "https://api.z.ai:8888",
        "https://api.kimi.com/v1",
        "https://opencode.ai/zen/v1",
        "https://api.x.ai/v1",
        "https://trustedrouter.com/v1",
        "https://api.trustedrouter.com.example.org/v1",
    ] {
        assert_eq!(Api::service(url), None);
    }
    assert_eq!(Api::service("https://api.kimi.com/coding/v1"), Some(Api::Kimi));
    assert_eq!(Api::service("https://open.bigmodel.cn/api/coding/paas/v4"), Some(Api::Zhipu));
    assert_eq!(Api::service("https://api.trustedrouter.com/v1"), Some(Api::TrustedRouter));
}

#[test]
fn handles_percentages_fractions_times_and_missing_buckets() {
    let rows = limits(parse::api(
        Api::Cursor,
        &json!({"billingCycleEnd":"2025-01-01T00:00:00Z","planUsage":{"totalPercentUsed":88,"autoPercentUsed":0,"apiPercentUsed":21}}),
    ));
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[1].used_percent, 0.);
    assert_eq!(rows[0].resets_ms, Some(1735689600000.));
    let spend = json!({"planUsage":{"totalSpend":500,"limit":2000}});
    assert_eq!(limits(parse::api(Api::Cursor, &spend))[0].used_percent, 25.);
    let rows = limits(parse::api(
        Api::Go,
        &json!({"usage":{"rolling":{"percent":5,"resetsAt":1735689600},"weekly":{"percent":42},"monthly":{"percent":62}}}),
    ));
    assert_eq!(rows[0].resets_ms, Some(1735689600000.));
    assert_eq!(rows[2].window, "monthly");
    let rows = limits(parse::api(
        Api::KimiGlobal,
        &json!({"usage":{"limit":"100","remaining":"60"},"limits":[{"window":{"duration":300,"timeUnit":"TIME_UNIT_MINUTE"},"detail":{"limit":"20","used":"8","resetTime":"1735689600000"}},{"limit":0,"used":0}]}),
    ));
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1], AgentLimit { window: "five_hour".into(), used_percent: 40., resets_ms: Some(1735689600000.) });
    let rows = limits(parse::api(
        Api::Gemini,
        &json!({"buckets":[{"modelId":"gemini-pro","remainingFraction":0.25},{"modelId":"unknown"}]}),
    ));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].used_percent, 75.);
}

#[test]
fn uses_only_real_caps_and_never_sends_raw_data_to_the_ui() {
    let key = json!({"data":{"usage":140,"limit":100,"limit_remaining":35,"label":"private"}});
    assert_eq!(limits(parse::api(Api::OpenRouter, &key))[0].used_percent, 65.);
    assert!(parse::api(Api::OpenRouter, &json!({"data":{"usage":10,"limit":null}})).is_none());
    let report = parse::api(Api::TrustedRouter, &key);
    assert_eq!(report.as_ref().unwrap()["plan"], "TrustedRouter");
    assert_eq!(limits(report)[0].used_percent, 65.);
    assert!(parse::api(Api::TrustedRouter, &json!({"data":{"usage":10,"limit":null}})).is_none());
    let rows = limits(parse::api(
        Api::MiniMaxCn,
        &json!({"model_remains":[{"model_name":"M2","current_interval_remaining_percent":20,"current_weekly_usage_count":5,"current_weekly_total_count":50}]}),
    ));
    assert_eq!((rows[0].used_percent, rows[1].used_percent), (80., 10.));
    assert_eq!(rows[1].window, "M2 · seven_day");
    let rows = limits(parse::api(
        Api::Zai,
        &json!({"data":{"limits":[{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":38},{"type":"TIME_LIMIT","usage":200,"currentValue":10}]}}),
    ));
    assert_eq!(rows[0].window, "5h · tokens");
    assert_eq!(rows[1].used_percent, 5.);
    let rows = limits(parse::api(
        Api::Grok,
        &json!({"config":{"creditUsagePercent":82,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY"}}}),
    ));
    assert_eq!(rows[0].window, "seven_day");
    assert!(parse::api(Api::Grok, &json!({"config":{"used":{"val":300}}})).is_none());
    assert_eq!(
        limits(parse::api(Api::Synthetic, &json!({"rollingFiveHourLimit":{"remaining":7,"max":10}})))[0].used_percent,
        30.
    );
    assert_eq!(
        limits(parse::api(
            Api::Umans,
            &json!({"limits":{"requests":{"limit":20}},"usage":{"requests_in_window":12,"weighted_in_window":6}})
        ))[0]
            .used_percent,
        30.
    );
}

#[test]
fn oauth_reports_use_the_declared_window_and_omit_identity() {
    let rows = limits(parse::api(
        Api::Codex,
        &json!({"email":"private","plan_type":"pro","rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20}}}),
    ));
    assert_eq!(rows[0].window, "seven_day");
    let rows = limits(parse::api(
        Api::Claude,
        &json!({"seven_day_opus":{"utilization":21},"five_hour":{"utilization":null},"accessToken":"private"}),
    ));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].window, "seven_day_opus");
}

#[test]
fn cli_reports_require_the_selected_provider_and_valid_buckets() {
    let agy = json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"window":"5h","remaining_fraction":0},{"window":"weekly","remaining_fraction":0.75}]}]}}});
    let rows = limits(parse::cli("antigravity-acp", &agy, None));
    assert_eq!(rows[0].used_percent, 100.);
    assert_eq!(rows[1].window, "Gemini · seven_day");
    let jcode = json!({"providers":[{"provider_name":"a","limits":[{"name":"7d","usage_percent":12}]},{"provider_name":"b","limits":[{"name":"5h","usage_percent":18}]}]});
    assert!(parse::cli("jcode", &jcode, None).is_none());
    assert_eq!(limits(parse::cli("jcode", &jcode, Some("b/test")))[0].used_percent, 18.);
    let omp = json!({"reports":[{"provider":"zai","limits":[{"amount":{"usedFraction":0.125},"window":{"resetsAt":1735689600000u64}}]}]});
    assert!(parse::cli("omp", &omp, Some("other/test")).is_none());
    assert_eq!(limits(parse::cli("omp", &omp, Some("zai/test")))[0].used_percent, 12.5);
    assert!(parse::cli("hermes", &json!({"windows":[{"used_percent":"NaN"}]}), None).is_none());
}

#[test]
fn registry_installs_read_quota_except_legacy_antigravity_server() {
    for id in ["gemini", "cursor", "opencode", "kimi", "codex-acp", "claude-acp"] {
        let mut spec = builtin_spec(id).unwrap();
        spec.source = AgentSource::Registry { version: "1.0.0".into(), update: None };
        assert!(matches!(Source::for_session(spec, false), Some(Source::Agent(_))), "{id}");
    }

    let mut legacy = builtin_spec("antigravity-acp").unwrap();
    legacy.source = AgentSource::Registry { version: "1.5.2".into(), update: None };
    legacy.command = "/tools/antigravity-acp/1.5.2/agy_acp_server.par".into();
    legacy.args.clear();
    assert!(Source::for_session(legacy, false).is_none());

    let mut current = builtin_spec("antigravity-acp").unwrap();
    current.source = AgentSource::Registry { version: "1.5.32".into(), update: None };
    current.command = "/tools/antigravity-acp/1.5.32/antigravity".into();
    current.args = vec!["acp".into(), "--process-per-session".into()];
    assert!(matches!(Source::for_session(current, false), Some(Source::Agent(_))));

    let mut custom = builtin_spec("antigravity-acp").unwrap();
    custom.source = AgentSource::Custom;
    assert!(Source::for_session(custom, false).is_none());
}

#[test]
fn antigravity_parser_trims_models_suffix_and_skips_disabled_buckets() {
    let agy = json!({
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.67, "reset_time": "2026-12-20T02:08:46Z"},
                            {"id": "gemini-disabled", "window": "5h", "remaining_fraction": 0.0, "disabled": true}
                        ]
                    },
                    {
                        "name": "Claude and GPT models",
                        "buckets": [
                            {"id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"}
                        ]
                    }
                ]
            }
        }
    });
    let rows = limits(parse::cli("antigravity-acp", &agy, None));
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].window, "Gemini · seven_day");
    assert!((rows[0].used_percent - 33.0).abs() < 1e-6);
    assert!(rows[0].resets_ms.is_some());
    assert_eq!(rows[1].window, "Claude and GPT · five_hour");
    assert_eq!(rows[1].used_percent, 0.0);
    assert_eq!(rows[1].resets_ms, None);
}

#[cfg(unix)]
#[tokio::test]
async fn antigravity_usage_falls_back_to_slash_command_for_older_clis() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("agy");
    std::fs::write(
        &script,
        concat!(
            "#!/bin/sh\n",
            "if [ \"$1\" = \"usage\" ]; then exit 2; fi\n",
            "if [ \"$1\" = \"-p\" ] && [ \"$2\" = \"/usage\" ] && [ \"$3\" = \"--output-format\" ] && [ \"$4\" = \"json\" ]; then\n",
            "  printf '%s' '{\"status\":\"SUCCESS\",\"command\":{\"name\":\"usage\",\"data\":{\"groups\":[{\"name\":\"Gemini Models\",\"buckets\":[{\"window\":\"5h\",\"remaining_fraction\":0.75}]}]}}}'\n",
            "  exit 0\n",
            "fi\n",
            "exit 1\n",
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut spec = builtin_spec("antigravity-acp").unwrap();
    spec.command = script.to_string_lossy().into_owned();
    spec.env = vec![("HOME".into(), dir.path().to_string_lossy().into_owned())];
    let source = Source::for_session(spec, false).unwrap();
    let rows = limits(source.read(None).await);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].window, "Gemini · five_hour");
    assert_eq!(rows[0].used_percent, 25.0);
}
