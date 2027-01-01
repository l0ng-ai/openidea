//! A server with a self-signed certificate: refused, unless the private environment file
//! turns the check off.

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;

/// Answers every connection with an empty `200`, on a port of its own.
fn serve() -> u16 {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tls");
    let cert = CertificateDer::from_pem_file(fixtures.join("cert.pem")).unwrap();
    let key = PrivateKeyDer::from_pem_file(fixtures.join("key.pem")).unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap();
    let config = Arc::new(config);
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for socket in listener.incoming().flatten() {
            let connection = rustls::ServerConnection::new(config.clone()).unwrap();
            let mut tls = rustls::StreamOwned::new(connection, socket);
            // A client that refuses the certificate ends the handshake here.
            if tls.read(&mut [0; 4096]).is_ok() {
                let _ = tls.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                tls.conn.send_close_notify();
                let _ = tls.flush();
            }
        }
    });
    port
}

async fn run(dir: &Path, port: u16, env: &str) -> ide_http::HttpExchange {
    let text = format!("GET https://127.0.0.1:{port}/\n");
    let file = dir.join("a.http");
    let input = ide_http::RunInput::new(&text, 0, Some(&file), Some(dir), Some(env));
    ide_http::run(input, &HashMap::new(), &ide_core::CancellationToken::new()).await.unwrap().0
}

#[tokio::test]
async fn a_self_signed_certificate_needs_the_check_turned_off() {
    let port = serve();
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("http-client.private.env.json"),
        r#"{ "dev": { "SSLConfiguration": { "verifyHostCertificate": false } }, "prod": {} }"#,
    )
    .unwrap();

    let refused = run(dir.path(), port, "prod").await;
    assert!(refused.response.is_none());
    assert!(refused.entry.error.unwrap().contains("certificate"));

    let accepted = run(dir.path(), port, "dev").await;
    assert_eq!(accepted.entry.error, None);
    assert_eq!(accepted.response.unwrap().status, 200);

    // The unchecked client is not reused for an environment that checks.
    assert!(run(dir.path(), port, "prod").await.response.is_none());
}
