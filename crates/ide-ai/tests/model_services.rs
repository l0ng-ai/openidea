use ide_ai::{AiCatalog, AiProtocol::*, SecretStore};
use ide_core::IdeResult;
use parking_lot::Mutex;

struct Store(Mutex<String>);
impl SecretStore for Store {
    fn get(&self, _: &str) -> Option<String> {
        Some(self.0.lock().clone())
    }
    fn set(&self, _: &str, value: &str) -> IdeResult<()> {
        *self.0.lock() = value.into();
        Ok(())
    }
    fn delete(&self, _: &str) {
        unreachable!()
    }
    fn keys(&self, _: &str) -> Vec<String> {
        unreachable!()
    }
}
fn legacy() -> Store {
    Store(Mutex::new(
        serde_json::json!({
            "revision":"r1","services":[{"id":"s1","name":"gateway","apiKey":"test-key","protocol":"anthropic",
            "baseUrl":"https://example.org","model":"alpha","agents":["claude","opencode"]}]
        })
        .to_string(),
    ))
}

#[test]
fn legacy_services_can_share_a_key_with_independent_model_choices() {
    let store = legacy();
    let mut draft = AiCatalog::read(&store).unwrap().redacted();
    assert!(!serde_json::to_string(&draft).unwrap().contains("test-key"));
    let mut second = draft.services[0].models[0].clone();
    second.id = "beta".into();
    second.protocol = Responses;
    draft.services[0].models.push(second);
    let selection = draft.bindings.get_mut("agent/opencode").unwrap();
    selection.protocol = Responses;
    selection.model = "beta".into();
    let stale = AiCatalog::read(&store).unwrap().redacted();
    let result = draft.save(&store, |_, _| true).unwrap();
    assert!(result.services[0].api_key.is_none());
    assert!(stale.save(&store, |_, _| true).is_err());
    let current = AiCatalog::read(&store).unwrap();
    for (agent, model) in [("agent/claude", "alpha"), ("agent/opencode", "beta")] {
        let resolved = current.resolve(&current.bindings[agent]).unwrap();
        assert_eq!(resolved.api_key.as_deref(), Some("test-key"));
        assert_eq!(resolved.model, model);
    }
    let mut draft = current.redacted();
    draft.services[0].models[1].enabled = false;
    assert!(draft.save(&store, |_, _| true).is_err());
}

#[test]
fn saved_keys_are_scoped_to_the_original_endpoint() {
    let saved = AiCatalog::read(&legacy()).unwrap();
    let mut service = AiCatalog::read(&legacy()).unwrap().redacted().services.remove(0);
    for url in [
        "http://external.example",
        "https://user:key@example.org",
        "https://example.org/#key",
        "file:///tmp",
        "https://example.org?key=value",
        "https://elsewhere.example",
    ] {
        service.base_url = url.into();
        assert!(saved.prepare(&mut service).is_err());
    }
    service.base_url = "https://example.org".into();
    service.anthropic_path = "/new".into();
    assert!(saved.prepare(&mut service).is_err());
    service.api_key = Some(String::new());
    saved.prepare(&mut service).unwrap();
    assert!(!service.has_key);
    assert_eq!(service.endpoint(Anthropic), "https://example.org/new");
    service.anthropic_path = "../other".into();
    assert!(saved.prepare(&mut service).is_err());
}

#[tokio::test]
async fn list_models_only_sends_a_catalog_request() {
    use std::io::{BufRead, BufReader, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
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

#[tokio::test]
async fn model_probes_use_the_selected_protocol_not_the_discovery_protocol() {
    use std::io::{BufRead, BufReader, Read, Write};
    for (protocol, path, auth, output) in [
        (Responses, "/v1/responses", "authorization: Bearer test-key", "output"),
        (ChatCompletions, "/v1/chat/completions", "authorization: Bearer test-key", "choices"),
        (Anthropic, "/v1/messages", "x-api-key: test-key", "content"),
        (AnthropicBearer, "/v1/messages", "authorization: Bearer test-key", "content"),
        (Gemini, "/v1beta/models/alpha:generateContent", "x-goog-api-key: test-key", "candidates"),
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
        item.base_url = format!("http://{}", listener.local_addr().unwrap());
        item.openai_path = "/v1".into();
        item.models[0].protocol = protocol;
        let mock = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&socket);
            let headers: Vec<_> =
                reader.by_ref().lines().map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
            assert!(headers[0].starts_with(&format!("POST {path} ")));
            assert!(headers.iter().any(|line| line.eq_ignore_ascii_case(auth)));
            let len = headers
                .iter()
                .find_map(|line| line.to_lowercase().strip_prefix("content-length: ")?.parse::<usize>().ok())
                .unwrap();
            let mut body = vec![0; len];
            reader.read_exact(&mut body).unwrap();
            assert!(String::from_utf8(body).unwrap().contains("Reply OK"));
            let body = serde_json::json!({(output):[{"text":"OK"}]}).to_string();
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        });
        item.test_model(&item.models[0]).await.unwrap();
        mock.join().unwrap();
    }
}
