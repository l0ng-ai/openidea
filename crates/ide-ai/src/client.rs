use super::{AiModel, AiProtocol, AiService, valid_id};
use AiProtocol::*;
use ide_core::{IdeError, IdeResult};
use serde_json::{Value, json};
use std::time::Duration;

impl AiService {
    async fn request(&self, protocol: AiProtocol, mut request: reqwest::RequestBuilder) -> IdeResult<Value> {
        self.validate()?;
        request = request.timeout(Duration::from_secs(self.timeout_seconds.into()));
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
        let failed = || IdeError::unavailable("Model service request failed");
        let mut response = request.send().await.map_err(|_| failed())?;
        if !response.status().is_success() {
            return Err(IdeError::unavailable(format!("HTTP {}", response.status().as_u16())));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
            if body.len() + chunk.len() > 4 * 1024 * 1024 {
                return Err(failed());
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| failed())
    }

    pub async fn list_models(&self) -> IdeResult<Vec<String>> {
        let (path, list, field) = match self.protocol {
            Anthropic | AnthropicBearer => ("/v1/models", "data", "id"),
            Gemini => ("/v1beta/models", "models", "name"),
            _ => ("/models", "data", "id"),
        };
        let client = ide_http::client::shared_without_redirects()?;
        let result = self.request(self.protocol, client.get(format!("{}{path}", self.endpoint(self.protocol)))).await?;
        let mut models: Vec<_> = result[list]
            .as_array()
            .ok_or_else(|| IdeError::unavailable("Invalid model list"))?
            .iter()
            .filter_map(|m| m[field].as_str())
            .map(|id| if self.protocol == Gemini { id.strip_prefix("models/").unwrap_or(id) } else { id })
            .filter(|id| valid_id(id))
            .map(str::to_owned)
            .collect();
        models.sort();
        models.dedup();
        Ok(models)
    }

    pub async fn test_model(&self, model: &AiModel) -> IdeResult<()> {
        let invalid = || IdeError::invalid("Invalid model");
        let id = &model.id;
        if !valid_id(id) || !self.models.contains(model) {
            return Err(invalid());
        }
        let base = self.endpoint(model.protocol);
        let prompt = "Reply OK";
        let messages = json!([{"role":"user","content":prompt}]);
        let (url, body, output) = match model.protocol {
            Responses => (
                format!("{base}/responses"),
                json!({"model":id,"input":prompt,"max_output_tokens":32,"store":false}),
                "output",
            ),
            ChatCompletions => {
                (format!("{base}/chat/completions"), json!({"model":id,"messages":messages,"max_tokens":16}), "choices")
            }
            Anthropic | AnthropicBearer => {
                (format!("{base}/v1/messages"), json!({"model":id,"messages":messages,"max_tokens":16}), "content")
            }
            Gemini => {
                let mut url = reqwest::Url::parse(&base).map_err(|_| invalid())?;
                url.path_segments_mut().map_err(|_| invalid())?.extend([
                    "v1beta",
                    "models",
                    &format!("{id}:generateContent"),
                ]);
                (
                    url.to_string(),
                    json!({"contents":[{"parts":[{"text":prompt}]}],"generationConfig":{"maxOutputTokens":16}}),
                    "candidates",
                )
            }
        };
        let client = ide_http::client::shared_without_redirects()?;
        let request = client.post(url).header("content-type", "application/json").body(body.to_string());
        let result = self.request(model.protocol, request).await?;
        if result[output].as_array().is_some_and(|items| !items.is_empty()) && result["error"].is_null() {
            Ok(())
        } else {
            Err(IdeError::unavailable("Invalid model response"))
        }
    }
}
