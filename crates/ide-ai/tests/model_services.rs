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
fn a_version_segment_the_client_adds_itself_is_not_repeated() {
    let mut service = AiCatalog::read(&legacy()).unwrap().services.remove(0);
    service.base_url = "http://localhost:8080/v1/".into();
    assert_eq!(service.endpoint(Responses), "http://localhost:8080/v1");
    assert_eq!(service.endpoint(ChatCompletions), "http://localhost:8080/v1");
    assert_eq!(service.endpoint(Anthropic), "http://localhost:8080");
    assert_eq!(service.endpoint(AnthropicBearer), "http://localhost:8080");
    service.base_url = "https://example.org".into();
    service.anthropic_path = "/anthropic/v1".into();
    service.gemini_path = "/v1beta".into();
    assert_eq!(service.endpoint(Anthropic), "https://example.org/anthropic");
    assert_eq!(service.endpoint(Gemini), "https://example.org");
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

#[test]
fn plain_http_is_allowed_for_loopback_and_lan_hosts_only() {
    let saved = AiCatalog::default();
    let check = |url: &str| {
        let mut service = AiCatalog::read(&legacy()).unwrap().services.remove(0);
        service.id = "lan".into();
        service.api_key = None;
        service.has_key = false;
        service.base_url = url.into();
        saved.prepare(&mut service)
    };
    for url in [
        "http://localhost:11434/v1",
        "http://LOCALHOST:11434/v1",
        "http://localhost.:11434/v1",
        "http://ollama.localhost:11434/v1",
        "http://127.0.0.1:8000/v1",
        "http://127.0.1.1:8000/v1",
        "http://10.0.0.5:8000/v1",
        "http://172.16.0.1:8000/v1",
        "http://172.31.255.254:8000/v1",
        "http://192.168.1.100:8000/v1",
        "http://100.64.0.1:8000/v1",
        "http://100.127.255.254:8000/v1",
        "http://[::1]:8000/v1",
        "http://[fc00::1]:8000/v1",
        "http://[fd12:3456::1]:8000/v1",
        "http://[::ffff:127.0.0.1]:8000/v1",
        "http://[::ffff:192.168.1.100]:8000/v1",
        "http://[::ffff:100.64.1.2]:8000/v1",
        "http://mac-studio.local:11434/v1",
        "http://mac-studio.local.:11434/v1",
        "http://host.docker.internal:11434/v1",
        "http://gpu.home.arpa:8000/v1",
        "http://gpu.lan:8000/v1",
        "http://server.localdomain:8000/v1",
        "http://ollama:11434/v1",
        "http://gpu-server:8000/v1",
    ] {
        assert!(check(url).is_ok(), "expected LAN/local HTTP to be accepted: {url}");
    }
    for url in [
        "http://external.example",
        "http://localhost.example.com:8000/v1",
        "http://192.168.1.100.nip.io:8000/v1",
        "http://8.8.8.8:8000/v1",
        "http://0.0.0.0:8000/v1",
        "http://169.254.169.254/latest",
        "http://172.15.255.255:8000/v1",
        "http://172.32.0.1:8000/v1",
        "http://192.169.1.100:8000/v1",
        "http://100.63.255.255:8000/v1",
        "http://100.128.0.1:8000/v1",
        "http://[::]:8000/v1",
        "http://[fc::1]:8000/v1",
        "http://[fe80::1]:8000/v1",
        "http://[2001:db8::1]:8000/v1",
        "http://[::ffff:8.8.8.8]:8000/v1",
        "http://[::ffff:169.254.169.254]:8000/v1",
        "http://[::ffff:0.0.0.0]:8000/v1",
        "http://.:8000/v1",
        "http://..:8000/v1",
        "http://.local:8000/v1",
        "http://a..local:8000/v1",
        "http://com.:8000/v1",
        "http://user:pass@192.168.1.100:8000/v1",
        "http://192.168.1.100:8000/v1?x=1",
        "http://192.168.1.100:8000/v1#frag",
    ] {
        assert!(check(url).is_err(), "expected HTTP URL to be rejected: {url}");
    }
}

#[test]
fn resolved_models_carry_same_protocol_siblings_for_model_lists() {
    let mut catalog = AiCatalog::read(&legacy()).unwrap();
    let service = &mut catalog.services[0];
    service.models = vec![
        ide_ai::AiModel { id: "alpha".into(), protocol: Anthropic, enabled: true },
        ide_ai::AiModel { id: "beta".into(), protocol: Anthropic, enabled: true },
        ide_ai::AiModel { id: "off".into(), protocol: Anthropic, enabled: false },
        ide_ai::AiModel { id: "other-wire".into(), protocol: Responses, enabled: true },
    ];
    let resolved = catalog.resolve(&catalog.bindings["agent/claude"]).unwrap();
    assert_eq!(resolved.model, "alpha");
    assert_eq!(resolved.siblings, ["beta"]);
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
async fn gemini_model_list_keeps_only_chat_models() {
    use std::io::{BufRead, BufReader, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
    item.protocol = Gemini;
    item.base_url = format!("http://{}", listener.local_addr().unwrap());
    let mock = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let headers: Vec<_> =
            BufReader::new(&socket).lines().map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
        assert!(headers[0].starts_with("GET /v1beta/models "));
        let body = r#"{"models":[
            {"name":"models/chat","supportedGenerationMethods":["generateContent"]},
            {"name":"models/embed","supportedGenerationMethods":["embedContent"]},
            {"name":"models/both","supportedGenerationMethods":["generateContent","embedContent"]},
            {"name":"models/no-methods"}
        ]}"#;
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    });
    assert_eq!(item.list_models().await.unwrap(), ["both", "chat"]);
    mock.join().unwrap();
}

#[tokio::test]
async fn anthropic_model_list_follows_pagination() {
    use std::io::{BufRead, BufReader, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
    item.base_url = format!("http://{}", listener.local_addr().unwrap());
    let mock = std::thread::spawn(move || {
        for (index, expected) in [(0usize, "/v1/models"), (1, "/v1/models?after_id=a")] {
            let (mut socket, _) = listener.accept().unwrap();
            let headers: Vec<_> =
                BufReader::new(&socket).lines().map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
            assert!(headers[0].starts_with(&format!("GET {expected} ")), "{}", headers[0]);
            let body = if index == 0 {
                r#"{"data":[{"id":"a"}],"has_more":true,"last_id":"a"}"#
            } else {
                r#"{"data":[{"id":"b"}],"has_more":false}"#
            };
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    assert_eq!(item.list_models().await.unwrap(), ["a", "b"]);
    mock.join().unwrap();
}

#[tokio::test]
async fn transient_server_errors_are_retried_with_backoff() {
    use std::io::{BufRead, BufReader, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
    item.protocol = ChatCompletions;
    item.base_url = format!("http://{}", listener.local_addr().unwrap());
    item.openai_path = "/v1".into();
    let mock = std::thread::spawn(move || {
        for attempt in 0..2 {
            let (mut socket, _) = listener.accept().unwrap();
            let headers: Vec<_> =
                BufReader::new(&socket).lines().map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
            assert!(headers[0].starts_with("GET /v1/models "));
            if attempt == 0 {
                let body = r#"{"error":"overloaded"}"#;
                write!(socket, "HTTP/1.1 429 Too Many Requests\r\nContent-Length: {}\r\n\r\n{body}", body.len())
                    .unwrap();
            } else {
                let body = r#"{"data":[{"id":"m1"}]}"#;
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
            }
        }
    });
    assert_eq!(item.list_models().await.unwrap(), ["m1"]);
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

#[tokio::test]
async fn a_response_without_a_model_list_is_an_error() {
    use std::io::{BufRead, BufReader, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
    item.base_url = format!("http://{}", listener.local_addr().unwrap());
    let mock = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let _: Vec<_> =
            BufReader::new(&socket).lines().map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
        let body = r#"{"error":"not a model list"}"#;
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    });
    assert!(item.list_models().await.is_err());
    mock.join().unwrap();
}

/// Serves `replies` in turn, one connection each, and returns the request bodies.
fn serve(replies: Vec<serde_json::Value>) -> (String, std::thread::JoinHandle<Vec<serde_json::Value>>) {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let mock = std::thread::spawn(move || {
        replies
            .into_iter()
            .map(|reply| {
                let (mut socket, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(&socket);
                let headers: Vec<_> =
                    reader.by_ref().lines().map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
                let len = headers
                    .iter()
                    .find_map(|line| line.to_lowercase().strip_prefix("content-length: ")?.parse::<usize>().ok())
                    .unwrap();
                let mut body = vec![0; len];
                reader.read_exact(&mut body).unwrap();
                let reply = reply.to_string();
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}",
                    reply.len()
                )
                .unwrap();
                serde_json::from_slice(&body).unwrap()
            })
            .collect()
    });
    (url, mock)
}

#[tokio::test]
async fn a_completion_is_the_text_of_the_reply_in_every_protocol() {
    use serde_json::json;
    for (protocol, reply, limit) in [
        (
            Responses,
            json!({"status":"completed","output":[
                {"type":"reasoning","content":[{"type":"reasoning_text","text":"hmm"}]},
                {"type":"message","content":[{"type":"output_text","text":" Fix it\n"}]},
            ]}),
            None,
        ),
        (
            ChatCompletions,
            json!({"choices":[{"finish_reason":"stop","message":{"content":"<think>hmm</think>\nFix it"}}]}),
            None,
        ),
        (
            Anthropic,
            json!({"stop_reason":"end_turn","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Fix it"}]}),
            Some(4096),
        ),
        (
            Gemini,
            json!({"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"hmm","thought":true},{"text":"Fix it"}]}}]}),
            None,
        ),
    ] {
        let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
        let (url, mock) = serve(vec![reply]);
        item.base_url = url;
        item.models[0].protocol = protocol;
        assert_eq!(item.complete(&item.models[0], "Describe the change").await.unwrap(), "Fix it", "{protocol:?}");
        let request = mock.join().unwrap().remove(0);
        assert!(request.to_string().contains("Describe the change"));
        assert_eq!(request["max_tokens"].as_u64(), limit, "{protocol:?}");
    }
}

#[tokio::test]
async fn a_reply_without_text_or_cut_off_is_an_error() {
    use serde_json::json;
    let cut = json!({"choices":[{"finish_reason":"length","message":{"content":"Fix"}}]});
    let empty = json!({"choices":[{"finish_reason":"stop","message":{"content":null}}]});
    let mut item = AiCatalog::read(&legacy()).unwrap().services.remove(0);
    item.models[0].protocol = ChatCompletions;
    let (url, mock) = serve(vec![cut, empty]);
    item.base_url = url;
    let error = item.complete(&item.models[0], "Describe").await.unwrap_err();
    assert!(error.to_string().contains("cut off"), "{error}");
    let error = item.complete(&item.models[0], "Describe").await.unwrap_err();
    assert!(error.to_string().contains("did not reply"), "{error}");
    mock.join().unwrap();
}
