//! `GRPC` requests against a real gRPC server (tonic: health and reflection) and
//! a scripted HTTP/2 one for the framing a real server does not let a test choose.

use ide_core::CancellationToken;
use ide_http::{HttpExchange, RunInput};
use std::collections::HashMap;
use std::path::Path;
use tokio::net::TcpListener;

const HEALTH_PROTO: &str = r#"syntax = "proto3";
package grpc.health.v1;
message HealthCheckRequest { string service = 1; }
message HealthCheckResponse {
  enum ServingStatus { UNKNOWN = 0; SERVING = 1; NOT_SERVING = 2; SERVICE_UNKNOWN = 3; }
  ServingStatus status = 1;
}
service Health {
  rpc Check(HealthCheckRequest) returns (HealthCheckResponse);
  rpc Watch(HealthCheckRequest) returns (stream HealthCheckResponse);
}
"#;

#[derive(Clone, Copy, PartialEq)]
enum Reflection {
    V1,
    V1Alpha,
    None,
}

/// A tonic server with the health service (the `ready` service is serving).
async fn health_server(reflection: Reflection) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (reporter, health) = tonic_health::server::health_reporter();
    reporter.set_service_status("ready", tonic_health::ServingStatus::Serving).await;
    let descriptors = || {
        tonic_reflection::server::Builder::configure()
            .register_encoded_file_descriptor_set(tonic_health::pb::FILE_DESCRIPTOR_SET)
    };
    let mut routes = tonic::service::Routes::new(health);
    match reflection {
        Reflection::V1 => routes = routes.add_service(descriptors().build_v1().unwrap()),
        Reflection::V1Alpha => routes = routes.add_service(descriptors().build_v1alpha().unwrap()),
        Reflection::None => {}
    }
    tokio::spawn(async move {
        // The reporter owns the statuses the service answers with.
        let _reporter = reporter;
        tonic::transport::Server::builder()
            .add_routes(routes)
            .serve_with_incoming(tonic::transport::server::TcpIncoming::from(listener))
            .await
            .unwrap();
    });
    port
}

async fn run(text: &str, root: Option<&Path>) -> ide_core::IdeResult<HttpExchange> {
    let input = RunInput::new(text, 0, None, root, None);
    ide_http::run(input, &HashMap::new(), &CancellationToken::new()).await.map(|(exchange, _)| exchange)
}

fn json(exchange: &HttpExchange) -> serde_json::Value {
    serde_json::from_str(exchange.response.as_ref().unwrap().body.as_deref().unwrap()).unwrap()
}

#[tokio::test]
async fn unary_call_described_by_server_reflection() {
    for reflection in [Reflection::V1, Reflection::V1Alpha] {
        let port = health_server(reflection).await;
        let text = format!("GRPC localhost:{port}/grpc.health.v1.Health/Check\n\n{{\"service\": \"ready\"}}\n");
        let exchange = run(&text, None).await.unwrap();
        assert_eq!(exchange.entry.error, None);
        assert_eq!(exchange.entry.method, "GRPC");
        assert_eq!(exchange.entry.grpc_status.as_deref(), Some("OK"));
        let response = exchange.response.as_ref().unwrap();
        assert_eq!(response.version, "HTTP/2.0");
        assert_eq!(response.content_type.as_deref(), Some("application/json"));
        assert_eq!(response.grpc.as_ref().unwrap().code, 0);
        // Trailers are listed after the headers.
        assert!(response.headers.iter().any(|(k, v)| k == "grpc-status" && v == "0"), "{:?}", response.headers);
        assert_eq!(json(&exchange), serde_json::json!({"status": "SERVING"}));
    }
}

#[tokio::test]
async fn a_failed_call_reports_its_status_and_message() {
    let port = health_server(Reflection::V1).await;
    let text = format!("GRPC grpc://127.0.0.1:{port}/grpc.health.v1.Health/Check\n\n{{\"service\": \"absent\"}}\n");
    let exchange = run(&text, None).await.unwrap();
    assert_eq!(exchange.entry.grpc_status.as_deref(), Some("NOT_FOUND"));
    let response = exchange.response.unwrap();
    let status = response.grpc.unwrap();
    assert_eq!((status.code, status.name.as_str()), (5, "NOT_FOUND"));
    assert!(!status.message.is_empty());
    assert_eq!(response.body.as_deref(), Some(""));
}

#[tokio::test]
async fn an_empty_body_sends_the_default_message() {
    let port = health_server(Reflection::V1).await;
    let exchange = run(&format!("GRPC localhost:{port}/grpc.health.v1.Health/Check\n"), None).await.unwrap();
    assert_eq!(json(&exchange), serde_json::json!({"status": "SERVING"}));
}

#[tokio::test]
async fn the_projects_proto_files_describe_a_server_without_reflection() {
    let port = health_server(Reflection::None).await;
    let text = format!("GRPC localhost:{port}/grpc.health.v1.Health/Check\n\n{{\"service\": \"ready\"}}\n");

    let project = tempfile::tempdir().unwrap();
    let error = run(&text, Some(project.path())).await.unwrap().entry.error.unwrap();
    assert!(error.contains("grpc.health.v1.Health") && error.contains(".proto"), "{error}");

    let folder = project.path().join("api/grpc/health/v1");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("health.proto"), HEALTH_PROTO).unwrap();
    let exchange = run(&text, Some(project.path())).await.unwrap();
    assert_eq!(exchange.entry.error, None);
    assert_eq!(json(&exchange), serde_json::json!({"status": "SERVING"}));
}

#[tokio::test]
async fn bodies_and_methods_are_checked_against_the_description() {
    let port = health_server(Reflection::V1).await;
    let error = |text: String| async move { run(&text, None).await.unwrap().entry.error.unwrap() };

    let unknown_field = format!("GRPC localhost:{port}/grpc.health.v1.Health/Check\n\n{{\"nope\": 1}}\n");
    let message = error(unknown_field).await;
    assert!(message.contains("grpc.health.v1.HealthCheckRequest") && message.contains("nope"), "{message}");

    let message = error(format!("GRPC localhost:{port}/grpc.health.v1.Health/Missing\n")).await;
    assert!(message.contains("no method Missing"), "{message}");

    // A target without a method cannot be sent at all: no exchange, like an invalid URL.
    let refused = run(&format!("GRPC localhost:{port}/Check\n"), None).await.unwrap_err();
    assert!(refused.message.contains("package.Service/Method"), "{}", refused.message);
}

#[tokio::test]
async fn cancelling_ends_a_stream_that_never_does() {
    let port = health_server(Reflection::V1).await;
    let text = format!("GRPC localhost:{port}/grpc.health.v1.Health/Watch\n\n{{\"service\": \"ready\"}}\n");
    let cancel = CancellationToken::new();
    let input = RunInput::new(&text, 0, None, None, None);
    let stop = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        stop.cancel();
    });
    let error = ide_http::run(input, &HashMap::new(), &cancel).await.map(drop).unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
}

const GREETER_PROTO: &str = r#"syntax = "proto3";
package example;
import "example/types.proto";
service Greeter {
  rpc Hellos(HelloRequest) returns (stream HelloReply);
  rpc Collect(stream HelloRequest) returns (HelloReply);
}
"#;

const TYPES_PROTO: &str = r#"syntax = "proto3";
package example;
message HelloRequest { string name = 1; int64 count = 2; }
message HelloReply { string message = 1; }
"#;

/// A length-prefixed `HelloReply { message }`.
fn reply(message: &str) -> Vec<u8> {
    let mut out = vec![0, 0, 0, 0, message.len() as u8 + 2, 0x0a, message.len() as u8];
    out.extend_from_slice(message.as_bytes());
    out
}

/// An HTTP/2 server without reflection whose `Hellos` answers two messages cut
/// across DATA frames; returns the metadata and body `Hellos` was called with.
async fn greeter_server() -> (u16, tokio::sync::oneshot::Receiver<(http::HeaderMap, Vec<u8>)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (seen, received) = tokio::sync::oneshot::channel();
    let mut seen = Some(seen);
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut connection = h2::server::handshake(socket).await.unwrap();
        while let Some(Ok((request, mut respond))) = connection.accept().await {
            let head = http::Response::builder().header("content-type", "application/grpc");
            if !request.uri().path().ends_with("/Hellos") {
                let refused = head.header("grpc-status", "12").header("grpc-message", "no%20reflection").body(());
                respond.send_response(refused.unwrap(), true).unwrap();
                continue;
            }
            let seen = seen.take();
            // The request body only arrives while the connection is polled, so it is read off this loop.
            tokio::spawn(async move {
                let (parts, mut body) = request.into_parts();
                let mut bytes = Vec::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.unwrap();
                    body.flow_control().release_capacity(chunk.len()).unwrap();
                    bytes.extend_from_slice(&chunk);
                }
                if let Some(seen) = seen {
                    let _ = seen.send((parts.headers, bytes));
                }
                let mut stream = respond.send_response(head.body(()).unwrap(), false).unwrap();
                let messages = [reply("hello"), reply("again")].concat();
                for part in [&messages[..3], &messages[3..14], &messages[14..]] {
                    stream.send_data(part.to_vec().into(), false).unwrap();
                }
                let mut trailers = http::HeaderMap::new();
                trailers.insert("grpc-status", "0".parse().unwrap());
                trailers.insert("x-served-by", "test".parse().unwrap());
                stream.send_trailers(trailers).unwrap();
            });
        }
    });
    (port, received)
}

fn greeter_project() -> tempfile::TempDir {
    let project = tempfile::tempdir().unwrap();
    let folder = project.path().join("protos/example");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("greeter.proto"), GREETER_PROTO).unwrap();
    std::fs::write(folder.join("types.proto"), TYPES_PROTO).unwrap();
    project
}

#[tokio::test]
async fn a_server_stream_is_collected_into_an_array() {
    let (port, received) = greeter_server().await;
    let project = greeter_project();
    let text = format!(
        "@who = World\nGRPC localhost:{port}/example.Greeter/Hellos\nAuthorization: Bearer abc\nContent-Type: text/plain\n\n{{\"name\": \"{{{{who}}}}\", \"count\": \"3\"}}\n"
    );
    let exchange = run(&text, Some(project.path())).await.unwrap();
    assert_eq!(exchange.entry.error, None);
    assert_eq!(json(&exchange), serde_json::json!([{"message": "hello"}, {"message": "again"}]));
    let response = exchange.response.unwrap();
    assert!(response.grpc.unwrap().is_ok());
    assert_eq!(response.size, 14.0);
    assert!(response.headers.iter().any(|(k, v)| k == "x-served-by" && v == "test"));

    let (headers, body) = received.await.unwrap();
    assert_eq!(headers["authorization"], "Bearer abc");
    assert_eq!(headers["content-type"], "application/grpc");
    assert_eq!(headers["te"], "trailers");
    // HelloRequest { name: "World", count: 3 } in one uncompressed frame.
    assert_eq!(body, [&[0, 0, 0, 0, 9, 0x0a, 5][..], b"World", &[0x10, 3]].concat());
}

#[tokio::test]
async fn a_response_is_saved_to_the_file_the_request_names() {
    let (port, _received) = greeter_server().await;
    let project = greeter_project();
    let target = ide_core::canonicalize(project.path()).unwrap().join("out/hellos.json");
    let text = format!("GRPC localhost:{port}/example.Greeter/Hellos\n\n{{}}\n\n>> {}\n", target.display());
    let exchange = run(&text, Some(project.path())).await.unwrap();
    assert_eq!(exchange.entry.error, None);
    assert_eq!(exchange.response.as_ref().unwrap().saved_to.as_deref(), Some(target.as_path()));
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&target).unwrap()).unwrap();
    assert_eq!(saved, json(&exchange));
}

#[tokio::test]
async fn a_client_streaming_method_is_refused() {
    let (port, _received) = greeter_server().await;
    let project = greeter_project();
    let text = format!("GRPC localhost:{port}/example.Greeter/Collect\n\n{{}}\n");
    let error = run(&text, Some(project.path())).await.unwrap().entry.error.unwrap();
    assert!(error.contains("stream of messages"), "{error}");
}
