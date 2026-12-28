use super::{AiModel, AiProtocol, AiService, valid_id};
use AiProtocol::*;
use ide_core::{IdeError, IdeResult};
use serde_json::{Value, json};
use std::time::Duration;

/// Retry budget for transient failures (reference: 429/5xx, exponential backoff).
const MAX_ATTEMPTS: u32 = 3;
const RETRY_BASE_MS: u64 = 1_000;
const COMPLETION_TOKENS: u32 = 4_096;
const COMPLETION_TIMEOUT_SECONDS: u32 = 120;

impl AiService {
    /// Applies protocol headers and, when configured, the API key. Kept separate so
    /// every request (chat probes, model listing, and its retries) authenticates identically.
    fn auth(&self, protocol: AiProtocol, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let mut request = request;
        if matches!(protocol, Anthropic | AnthropicBearer) {
            request = request.header("anthropic-version", "2023-06-01");
        }
        if let Some(key) = self.api_key.as_deref().filter(|s| !s.is_empty()) {
            request = match protocol {
                Anthropic => request.header("x-api-key", key),
                Gemini => request.header("x-goog-api-key", key),
                _ => request.bearer_auth(key),
            };
        }
        // TrustedRouter reports usage by app name. No other provider gets the header.
        if reqwest::Url::parse(&self.base_url).is_ok_and(|url| url.host_str() == Some("api.trustedrouter.com")) {
            request = request.header("x-title", "OpenIDEA");
        }
        request
    }

    /// Sends one request and decodes a JSON body, retrying transient server failures
    /// (HTTP 429 or 5xx) with exponential backoff (1s, 2s, 4s). Other 4xx errors are
    /// configuration errors and are returned immediately.
    async fn request(&self, protocol: AiProtocol, request: reqwest::RequestBuilder) -> IdeResult<Value> {
        self.validate()?;
        let request = self.auth(protocol, request).timeout(Duration::from_secs(self.timeout_seconds.into()));
        let failed = || IdeError::unavailable("Provider request failed");
        for attempt in 0..MAX_ATTEMPTS {
            let mut response = request.try_clone().ok_or_else(failed)?.send().await.map_err(|_| failed())?;
            let status = response.status();
            if status.is_success() {
                let mut body = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
                    if body.len() + chunk.len() > 4 * 1024 * 1024 {
                        return Err(failed());
                    }
                    body.extend_from_slice(&chunk);
                }
                return serde_json::from_slice(&body).map_err(|_| failed());
            }
            let code = status.as_u16();
            let retryable = code == 429 || code >= 500;
            if !retryable || attempt + 1 >= MAX_ATTEMPTS {
                return Err(IdeError::unavailable(format!("HTTP {code}")));
            }
            tokio::time::sleep(Duration::from_millis(RETRY_BASE_MS << attempt)).await;
        }
        unreachable!("the loop returns on its last attempt")
    }

    pub async fn list_models(&self) -> IdeResult<Vec<String>> {
        let client = ide_http::client::shared_without_redirects()?;
        let models = match self.protocol {
            Gemini => self.list_gemini_models(&client).await?,
            Anthropic | AnthropicBearer => self.list_anthropic_models(&client).await?,
            _ => self.list_openai_models(&client).await?,
        };
        let mut models = models;
        models.sort();
        models.dedup();
        Ok(models)
    }

    /// OpenAI and OpenAI-compatible relays (`GET {base}/models` → `data[].id`).
    async fn list_openai_models(&self, client: &reqwest::Client) -> IdeResult<Vec<String>> {
        let value = self.request(self.protocol, client.get(format!("{}/models", self.endpoint(self.protocol)))).await?;
        Ok(model_list(&value, "data")?
            .iter()
            .filter_map(|m| m["id"].as_str().filter(|id| valid_id(id)).map(str::to_owned))
            .collect())
    }

    /// Anthropic lists up to 100 models per page and pages with `has_more` / `last_id`.
    async fn list_anthropic_models(&self, client: &reqwest::Client) -> IdeResult<Vec<String>> {
        let mut out = Vec::new();
        let mut after: Option<String> = None;
        loop {
            let mut url = format!("{}/v1/models", self.endpoint(self.protocol));
            if let Some(id) = &after {
                url.push_str("?after_id=");
                url.extend(id.bytes().map(|b| match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
                    _ => format!("%{b:02X}"),
                }));
            }
            let value = self.request(self.protocol, client.get(&url)).await?;
            let mut page: Vec<String> = model_list(&value, "data")?
                .iter()
                .filter_map(|m| m["id"].as_str().filter(|id| valid_id(id)).map(str::to_owned))
                .collect();
            let has_more = value["has_more"].as_bool().unwrap_or(false);
            let last = value["last_id"].as_str().map(str::to_owned);
            if page.is_empty() {
                break;
            }
            out.append(&mut page);
            if !has_more {
                break;
            }
            // Only follow the cursor when it advanced, so a misbehaving relay cannot loop.
            match last {
                Some(id) if after.as_deref() != Some(id.as_str()) => after = Some(id),
                _ => break,
            }
        }
        Ok(out)
    }

    /// Gemini returns every model, including embedding-only ones. Keep the ones that can
    /// chat (`generateContent`) and strip the `models/` prefix from their names.
    async fn list_gemini_models(&self, client: &reqwest::Client) -> IdeResult<Vec<String>> {
        let url = format!("{}/v1beta/models", self.endpoint(self.protocol));
        let value = self.request(self.protocol, client.get(&url)).await?;
        Ok(model_list(&value, "models")?
            .iter()
            .filter(|m| {
                m["supportedGenerationMethods"]
                    .as_array()
                    .is_some_and(|methods| methods.iter().any(|v| v.as_str() == Some("generateContent")))
            })
            .filter_map(|m| {
                let name = m["name"].as_str().unwrap_or("");
                let id = name.strip_prefix("models/").unwrap_or(name);
                valid_id(id).then(|| id.to_owned())
            })
            .collect())
    }

    /// The address and body that send `prompt` to `model` as one user message.
    fn prompt_request(&self, model: &AiModel, prompt: &str, max_tokens: Option<u32>) -> IdeResult<(String, Value)> {
        let invalid = || IdeError::invalid("Invalid model");
        let id = &model.id;
        if !valid_id(id) || !self.models.contains(model) {
            return Err(invalid());
        }
        let base = self.endpoint(model.protocol);
        let messages = json!([{"role":"user","content":prompt}]);
        let (url, mut body) = match model.protocol {
            Responses => (format!("{base}/responses"), json!({"model":id,"input":prompt,"store":false})),
            ChatCompletions => (format!("{base}/chat/completions"), json!({"model":id,"messages":messages})),
            Anthropic | AnthropicBearer => (format!("{base}/v1/messages"), json!({"model":id,"messages":messages})),
            Gemini => {
                let mut url = reqwest::Url::parse(&base).map_err(|_| invalid())?;
                url.path_segments_mut().map_err(|_| invalid())?.extend([
                    "v1beta",
                    "models",
                    &format!("{id}:generateContent"),
                ]);
                (url.to_string(), json!({"contents":[{"parts":[{"text":prompt}]}]}))
            }
        };
        if let Some(max) = max_tokens {
            match model.protocol {
                Responses => body["max_output_tokens"] = json!(max),
                Gemini => body["generationConfig"] = json!({"maxOutputTokens":max}),
                _ => body["max_tokens"] = json!(max),
            }
        }
        Ok((url, body))
    }

    async fn post(&self, protocol: AiProtocol, url: String, body: Value) -> IdeResult<Value> {
        let client = ide_http::client::shared_without_redirects()?;
        let request = client.post(url).header("content-type", "application/json").body(body.to_string());
        self.request(protocol, request).await
    }

    pub async fn test_model(&self, model: &AiModel) -> IdeResult<()> {
        let (max_tokens, output) = match model.protocol {
            Responses => (32, "output"),
            ChatCompletions => (16, "choices"),
            Anthropic | AnthropicBearer => (16, "content"),
            Gemini => (16, "candidates"),
        };
        let (url, body) = self.prompt_request(model, "Reply OK", Some(max_tokens))?;
        let result = self.post(model.protocol, url, body).await?;
        if result[output].as_array().is_some_and(|items| !items.is_empty()) && result["error"].is_null() {
            Ok(())
        } else {
            Err(IdeError::unavailable("Invalid model response"))
        }
    }

    /// The text `model` answers `prompt` with. No tools, no history: one request, one reply.
    pub async fn complete(&self, model: &AiModel, prompt: &str) -> IdeResult<String> {
        // Only Anthropic requires a limit; OpenAI's reasoning models refuse `max_tokens`.
        let max_tokens = matches!(model.protocol, Anthropic | AnthropicBearer).then_some(COMPLETION_TOKENS);
        let (url, body) = self.prompt_request(model, prompt, max_tokens)?;
        // The provider's timeout is meant for lists and probes; an answer takes longer to write.
        let service = Self { timeout_seconds: self.timeout_seconds.max(COMPLETION_TIMEOUT_SECONDS), ..self.clone() };
        let limit = Duration::from_secs(service.timeout_seconds.into());
        let result = tokio::time::timeout(limit, service.post(model.protocol, url, body))
            .await
            .map_err(|_| IdeError::unavailable("The model did not answer in time"))??;
        if !result["error"].is_null() {
            return Err(IdeError::unavailable("Invalid model response"));
        }
        let (text, cut_off) = reply(model.protocol, &result);
        if cut_off {
            return Err(IdeError::unavailable("The model's reply was cut off"));
        }
        let text = without_reasoning(&text).trim();
        if text.is_empty() {
            return Err(IdeError::unavailable("The model did not reply with text"));
        }
        Ok(text.to_owned())
    }
}

/// The text of a response, and whether it stopped at a token limit.
fn reply(protocol: AiProtocol, value: &Value) -> (String, bool) {
    let texts = |parts: &Value, kind: Option<&str>| -> String {
        parts
            .as_array()
            .into_iter()
            .flatten()
            .filter(|part| kind.is_none_or(|kind| part["type"] == kind) && part["thought"] != true)
            .filter_map(|part| part["text"].as_str())
            .collect()
    };
    match protocol {
        Responses => {
            let output = value["output"].as_array().into_iter().flatten();
            let text = output.map(|item| texts(&item["content"], Some("output_text"))).collect();
            (text, value["status"] == "incomplete")
        }
        ChatCompletions => {
            let choice = &value["choices"][0];
            let content = &choice["message"]["content"];
            let text = content.as_str().map_or_else(|| texts(content, Some("text")), str::to_owned);
            (text, choice["finish_reason"] == "length")
        }
        Anthropic | AnthropicBearer => (texts(&value["content"], Some("text")), value["stop_reason"] == "max_tokens"),
        Gemini => {
            let candidate = &value["candidates"][0];
            (texts(&candidate["content"]["parts"], None), candidate["finishReason"] == "MAX_TOKENS")
        }
    }
}

/// Some locally served models write their reasoning in front of the answer.
fn without_reasoning(text: &str) -> &str {
    text.trim_start()
        .strip_prefix("<think>")
        .and_then(|rest| rest.split_once("</think>"))
        .map_or(text, |(_, answer)| answer)
}

/// The array of models in a list response; anything else is not a model list.
fn model_list<'a>(value: &'a Value, field: &str) -> IdeResult<&'a Vec<Value>> {
    value[field].as_array().ok_or_else(|| IdeError::unavailable("Invalid model list"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_trustedrouter_is_told_the_app_name() {
        let client = ide_http::client::shared_without_redirects().unwrap();
        for (base_url, title) in [
            ("https://api.trustedrouter.com/v1", Some("OpenIDEA")),
            ("https://openrouter.ai/api/v1", None),
            ("https://api.trustedrouter.com.example.org/v1", None),
            ("http://localhost:8000/v1", None),
        ] {
            let service = AiService {
                id: "s1".into(),
                name: "Provider".into(),
                preset: "custom".into(),
                base_url: base_url.into(),
                protocol: ChatCompletions,
                models: Vec::new(),
                openai_path: String::new(),
                anthropic_path: String::new(),
                gemini_path: String::new(),
                timeout_seconds: 12,
                api_key: Some("test-key".into()),
                has_key: true,
            };
            let request = service.auth(ChatCompletions, client.get(base_url)).build().unwrap();
            let sent = request.headers().get("x-title").map(|value| value.to_str().unwrap());
            assert_eq!(sent, title, "{base_url}");
        }
    }
}
