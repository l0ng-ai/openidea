//! Asking a model the user configured in Settings, Model Services (API 1.28).
//! The host resolves the service's endpoint and key; a plugin never sees them.

use crate::Error;

/// The wire protocol of a model service, as the user configured it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AiProtocol {
    Responses,
    ChatCompletions,
    Anthropic,
    AnthropicBearer,
    Gemini,
}

#[cfg(target_arch = "wasm32")]
mod imp {
    use super::AiProtocol;
    use crate::Error;
    use crate::bindings::openidea::plugin as wit;

    fn error(e: wit::types::Error) -> Error {
        use wit::types::Error as E;
        match e {
            E::Denied(c) => Error::Denied(c),
            E::Stale => Error::Stale,
            E::NotFound(m) => Error::NotFound(m),
            E::Invalid(m) => Error::Invalid(m),
            E::Cancelled => Error::Cancelled,
            E::Failed(m) => Error::Failed(m),
        }
    }

    pub fn complete(service: &str, model: &str, protocol: AiProtocol, prompt: &str) -> Result<String, Error> {
        let protocol = match protocol {
            AiProtocol::Responses => wit::ai::AiProtocol::Responses,
            AiProtocol::ChatCompletions => wit::ai::AiProtocol::ChatCompletions,
            AiProtocol::Anthropic => wit::ai::AiProtocol::Anthropic,
            AiProtocol::AnthropicBearer => wit::ai::AiProtocol::AnthropicBearer,
            AiProtocol::Gemini => wit::ai::AiProtocol::Gemini,
        };
        wit::ai::complete(service, model, protocol, prompt).map_err(error)
    }
}

#[cfg(not(target_arch = "wasm32"))]
use crate::mock::current as imp;

/// The text `model` of service `service` answers `prompt` with, using `protocol`.
/// The service, model and protocol must match an enabled model of that service,
/// as the user configured it. No capability. Needs `engines.openidea = "^1.28"`.
pub fn complete(service: &str, model: &str, protocol: AiProtocol, prompt: &str) -> Result<String, Error> {
    imp::complete(service, model, protocol, prompt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{AiCompletionCall, MockHost};

    #[test]
    fn complete_records_the_call_and_returns_the_mock_reply() {
        let mock = MockHost::install();
        mock.set_ai_reply("hello");
        assert_eq!(complete("svc", "model-x", AiProtocol::ChatCompletions, "hi").unwrap(), "hello");
        assert_eq!(
            mock.ai_calls(),
            vec![AiCompletionCall {
                service: "svc".into(),
                model: "model-x".into(),
                protocol: AiProtocol::ChatCompletions,
                prompt: "hi".into(),
            }]
        );
    }
}
