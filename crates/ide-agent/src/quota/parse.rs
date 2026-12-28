use super::account::Api;
use crate::AgentLimit;
use serde_json::{Value, json};

fn num(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.parse().ok()).filter(|x| x.is_finite())
}

fn time(v: &Value) -> Option<f64> {
    crate::config::reset_date_ms(v).or_else(|| num(v).map(|n| if n < 1e11 { n * 1000. } else { n })).filter(|n| *n > 0.)
}

fn ratio(used: &Value, total: &Value, remaining: &Value) -> Option<f64> {
    let total = num(total).filter(|v| *v > 0.)?;
    let used = num(used).or_else(|| Some(total - num(remaining)?))?;
    Some(100. * used / total)
}

fn items(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

#[derive(Default)]
struct Report {
    limits: Vec<AgentLimit>,
}

impl Report {
    fn add(&mut self, label: &str, used: Option<f64>, resets_ms: Option<f64>) {
        let Some(percent) = used.filter(|x| x.is_finite()) else { return };
        let label = label.trim();
        if label.is_empty() || label.len() > 160 || label.chars().any(char::is_control) || self.limits.len() >= 64 {
            return;
        }
        let mut window = label.to_owned();
        let mut i = 1;
        while self.limits.iter().any(|l| l.window == window) {
            i += 1;
            window = format!("{label} ({i})");
        }
        self.limits.push(AgentLimit { window, used_percent: percent.clamp(0., 100.), resets_ms });
    }
    fn finish(self, plan: Option<&str>) -> Option<Value> {
        (!self.limits.is_empty()).then(|| json!({"limits":self.limits,"plan":plan.filter(|p|p.len()<=80)}))
    }

    fn kimi(&mut self, v: &Value, index: usize) {
        let d = if v["detail"]["limit"].is_null() { v } else { &v["detail"] };
        let Some(used) = ratio(&d["used"], &d["limit"], &d["remaining"]) else { return };
        let reset = ["resetTime", "reset_time", "resetAt", "reset_at"]
            .iter()
            .find_map(|k| time(&d[*k]).or_else(|| time(&v[*k])));
        let meta = [&v["window"], v, d];
        let duration = meta.iter().find_map(|m| num(&m["duration"])).map(|n| n as u64);
        let unit =
            meta.iter().find_map(|m| m["timeUnit"].as_str()).unwrap_or_default().trim_start_matches("TIME_UNIT_");
        let explicit =
            [v, d].into_iter().find_map(|m| ["name", "title", "scope"].into_iter().find_map(|k| m[k].as_str()));
        let label = match (duration, unit) {
            (Some(300), "MINUTE") | (Some(5), "HOUR") => "five_hour".into(),
            (Some(7), "DAY") | (Some(1), "WEEK") => "seven_day".into(),
            (Some(1), "MONTH") => "monthly".into(),
            _ if explicit.is_some() => explicit.unwrap_or_default().to_owned(),
            (Some(n), "MINUTE") => format!("{n}m"),
            (Some(n), "HOUR") => format!("{n}h"),
            (Some(n), "DAY") => format!("{n}d"),
            _ if index == 0 => "plan_usage".into(),
            _ => format!("Kimi · {index}"),
        };
        self.add(&label, Some(used), reset);
    }
}

pub(super) fn api(api: Api, data: &Value) -> Option<Value> {
    let mut r = Report::default();
    let mut plan = None;
    match api {
        Api::Cursor => {
            let reset = time(&data["billingCycleEnd"]);
            for (k, label) in [
                ("totalPercentUsed", "plan_usage"),
                ("autoPercentUsed", "cursor_auto"),
                ("apiPercentUsed", "cursor_api"),
            ] {
                r.add(label, num(&data["planUsage"][k]), reset);
            }
            if r.limits.is_empty() {
                let w = &data["planUsage"];
                r.add("plan_usage", ratio(&w["totalSpend"], &w["limit"], &w["remaining"]), reset);
            }
        }
        Api::Go => {
            plan = Some("Go");
            for (k, label) in [("rolling", "five_hour"), ("weekly", "seven_day"), ("monthly", "monthly")] {
                let w = &data["usage"][k];
                r.add(label, num(&w["percent"]), time(&w["resetsAt"]));
            }
        }
        Api::Kimi | Api::KimiGlobal => {
            r.kimi(&data["usage"], 0);
            for (i, w) in items(&data["limits"]).enumerate() {
                r.kimi(w, i + 1);
            }
        }
        Api::Gemini => {
            for w in items(&data["buckets"]) {
                if let Some(model) = w["modelId"].as_str() {
                    r.add(model, num(&w["remainingFraction"]).map(|n| (1. - n) * 100.), time(&w["resetTime"]));
                }
            }
        }
        Api::Claude => {
            for name in ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] {
                let w = &data[name];
                r.add(name, num(&w["utilization"]), time(&w["resets_at"]));
            }
        }
        Api::Codex => {
            plan = data["plan_type"].as_str();
            for name in ["primary_window", "secondary_window"] {
                let w = &data["rate_limit"][name];
                let label = match w["limit_window_seconds"].as_u64() {
                    Some(18000) => "five_hour".to_owned(),
                    Some(604800) => "seven_day".to_owned(),
                    Some(n) if n > 0 && n % 3600 == 0 => format!("{}h", n / 3600),
                    _ => "plan_usage".to_owned(),
                };
                r.add(&label, num(&w["used_percent"]), time(&w["reset_at"]));
            }
        }
        Api::Synthetic => {
            let w = &data["rollingFiveHourLimit"];
            r.add("five_hour", ratio(&Value::Null, &w["max"], &w["remaining"]), None);
            r.add("seven_day", num(&data["weeklyTokenLimit"]["percentRemaining"]).map(|n| 100. - n), None);
        }
        Api::Umans => {
            let l = &data["limits"]["requests"];
            let w = &data["usage"];
            plan = data["plan"]["display_name"].as_str();
            let used = ratio(&w["weighted_in_window"], &l["limit"], &w["weighted_remaining_requests"])
                .or_else(|| ratio(&w["requests_in_window"], &l["limit"], &w["remaining_requests"]));
            r.add(if l["window_seconds"] == 18000 { "five_hour" } else { "requests" }, used, None);
        }
        Api::Grok => {
            let c = &data["config"];
            let period = &c["currentPeriod"];
            if let Some(used) = num(&c["creditUsagePercent"]) {
                let label = match period["type"].as_str() {
                    Some("USAGE_PERIOD_TYPE_WEEKLY") => "seven_day",
                    Some("USAGE_PERIOD_TYPE_MONTHLY") => "monthly",
                    _ => "plan_usage",
                };
                r.add(label, Some(used), time(&period["end"]));
            } else {
                let used = if c["used"]["val"].is_null() { &data["usage"]["creditUsage"] } else { &c["used"]["val"] };
                r.add("monthly", ratio(used, &c["monthlyLimit"]["val"], &Value::Null), None);
            }
        }
        Api::OpenRouter | Api::TrustedRouter => {
            let d = &data["data"];
            plan = Some(if api == Api::TrustedRouter { "TrustedRouter" } else { "OpenRouter" });
            r.add(
                "key_limit",
                ratio(&Value::Null, &d["limit"], &d["limit_remaining"])
                    .or_else(|| ratio(&d["usage"], &d["limit"], &Value::Null)),
                None,
            );
        }
        Api::MiniMax | Api::MiniMaxCn => {
            if num(&data["base_resp"]["status_code"]).is_some_and(|n| n != 0.) {
                return None;
            }
            for w in items(&data["model_remains"]) {
                let model = w["model_name"].as_str().unwrap_or("MiniMax");
                for (period, label, reset) in
                    [("interval", "plan_usage", "end_time"), ("weekly", "seven_day", "weekly_end_time")]
                {
                    let prefix = format!("current_{period}");
                    let used = num(&w[format!("{prefix}_remaining_percent")]).map(|n| 100. - n).or_else(|| {
                        ratio(&w[format!("{prefix}_usage_count")], &w[format!("{prefix}_total_count")], &Value::Null)
                    });
                    r.add(&format!("{model} · {label}"), used, time(&w[reset]));
                }
            }
        }
        Api::Zai | Api::Zhipu => {
            for w in items(&data["data"]["limits"]) {
                let kind = match w["type"].as_str() {
                    Some("TOKENS_LIMIT") => "tokens",
                    Some("TIME_LIMIT") => "requests",
                    _ => continue,
                };
                let n = w["number"].as_u64().unwrap_or(1);
                let period = match w["unit"].as_u64() {
                    Some(3) => format!("{n}h"),
                    Some(4) => format!("{n}d"),
                    Some(5) => format!("{n}mo"),
                    Some(6) => format!("{n}w"),
                    _ => String::new(),
                };
                let label = if period.is_empty() { kind.to_owned() } else { format!("{period} · {kind}") };
                r.add(
                    &label,
                    num(&w["percentage"]).or_else(|| ratio(&w["currentValue"], &w["usage"], &w["remaining"])),
                    time(&w["nextResetTime"]),
                );
            }
        }
    }
    r.finish(plan)
}

// Some CLIs return all providers. Never guess between multiple accounts.
fn selected<'a>(rows: &'a Value, field: &str, model: Option<&str>) -> Option<&'a Value> {
    let provider = model.unwrap_or_default().split_once('/').map(|p| p.0);
    let mut matches = items(rows)
        .filter(|row| provider.is_none_or(|id| row[field].as_str().is_some_and(|s| s.eq_ignore_ascii_case(id))));
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

pub(super) fn cli(id: &str, data: &Value, model: Option<&str>) -> Option<Value> {
    let mut r = Report::default();
    let mut plan = None;
    match id {
        "antigravity-acp" if data["status"] == "SUCCESS" && data["command"]["name"] == "usage" => {
            for group in items(&data["command"]["data"]["groups"]) {
                let raw = group["name"].as_str().unwrap_or("Antigravity").trim();
                let name = raw
                    .rsplit_once(' ')
                    .filter(|(head, tail)| !head.is_empty() && tail.eq_ignore_ascii_case("models"))
                    .map_or(raw, |(head, _)| head.trim_end());
                let name = if name.is_empty() { "Antigravity" } else { name };
                for w in items(&group["buckets"]) {
                    if w["disabled"].as_bool() == Some(true) {
                        continue;
                    }
                    let window = match w["window"].as_str() {
                        Some("5h") => "five_hour",
                        Some("weekly") => "seven_day",
                        _ => w["name"].as_str().unwrap_or("plan_usage"),
                    };
                    r.add(
                        &format!("{name} · {window}"),
                        num(&w["remaining_fraction"]).map(|n| 100. * (1. - n)),
                        time(&w["reset_time"]),
                    );
                }
            }
        }
        "hermes" => {
            plan = data["plan"].as_str();
            for w in items(&data["windows"]) {
                r.add(w["label"].as_str().unwrap_or("plan_usage"), num(&w["used_percent"]), time(&w["resets_at"]));
            }
        }
        "jcode" => {
            let p = selected(&data["providers"], "provider_name", model)?;
            plan = p["provider_name"].as_str();
            for w in items(&p["limits"]) {
                r.add(w["name"].as_str().unwrap_or("plan_usage"), num(&w["usage_percent"]), time(&w["resets_at"]));
            }
        }
        "omp" => {
            let p = selected(&data["reports"], "provider", model)?;
            plan = p["provider"].as_str();
            for w in items(&p["limits"]) {
                let a = &w["amount"];
                let used = num(&a["usedFraction"])
                    .map(|n| n * 100.)
                    .or_else(|| num(&a["remainingFraction"]).map(|n| (1. - n) * 100.))
                    .or_else(|| ratio(&a["used"], &a["limit"], &a["remaining"]));
                r.add(w["label"].as_str().unwrap_or("plan_usage"), used, time(&w["window"]["resetsAt"]));
            }
        }
        _ => return None,
    }
    r.finish(plan)
}
