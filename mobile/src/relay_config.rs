//! Locally configured phone relay policy. Never fall back on an unreadable or
//! malformed explicit policy file because the phone may have opted into isolation.
use ide_pair::{PairError, RelaySettings};
use serde::Deserialize;
use std::path::Path;

#[derive(Deserialize)]
#[serde(untagged)]
enum RelayConfig {
    Legacy(Vec<String>),
    Config(CustomRelayConfig),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CustomRelayConfig {
    relay_urls: Vec<String>,
    #[serde(default)]
    use_only_custom_relays: bool,
}

pub(crate) fn load(path: &Path) -> Result<RelaySettings, PairError> {
    let config = match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<RelayConfig>(&bytes)
            .map_err(|e| PairError::Connect(format!("invalid relays.json: {e}")))?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => RelayConfig::Legacy(Vec::new()),
        Err(err) => return Err(err.into()),
    };
    let (urls, custom_only) = match config {
        RelayConfig::Legacy(urls) => (urls, false),
        RelayConfig::Config(config) => (config.relay_urls, config.use_only_custom_relays),
    };
    RelaySettings::parse(&urls.join(","), custom_only)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn absent_and_legacy_phone_configs_keep_ordinary_behavior() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("relays.json");
        assert_eq!(load(&path).unwrap(), RelaySettings::parse("", false).unwrap());
        std::fs::write(&path, r#"["https://relay.example.net","not-a-url"]"#).unwrap();
        assert_eq!(load(&path).unwrap(), RelaySettings::parse("https://relay.example.net", false).unwrap());
        std::fs::write(&path, r#"{"relayUrls":["https://relay.example.net"],"useOnlyCustomRelays":false}"#).unwrap();
        assert!(!load(&path).unwrap().custom_only());
    }

    #[test]
    fn explicit_phone_config_fails_closed_on_empty_invalid_and_malformed_values() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("relays.json");
        std::fs::write(&path, r#"{"relayUrls":["https://relay.example.net"],"useOnlyCustomRelays":true}"#).unwrap();
        assert_eq!(load(&path).unwrap(), RelaySettings::parse("https://relay.example.net", true).unwrap());
        for malformed in [
            r#"{"relayUrls":[],"useOnlyCustomRelays":true}"#,
            r#"{"relayUrls":["invalid"],"useOnlyCustomRelays":true}"#,
            r#"{"relayUrls":["https://122.51.164.233:443/"],"useOnlyCustomRelays":true}"#,
            r#"{"relayUrls":["https://relay.example.net"],"useOnlyCustomRelays":"true"}"#,
            r#"{"relayUrls":["https://relay.example.net"],"useOnlyCustomRelays":true"#,
        ] {
            std::fs::write(&path, malformed).unwrap();
            assert!(load(&path).is_err());
        }
    }
}
