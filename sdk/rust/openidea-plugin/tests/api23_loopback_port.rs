//! API 1.23 `auth.begin-loopback-port` tests against `MockHost`.
use openidea_plugin::mock::MockHost;
use openidea_plugin::{Error, host};

#[test]
fn mock_host_supports_fixed_port_and_ephemeral_loopback_listeners() {
    let host = MockHost::install();

    // Privileged ports (< 1024, non-zero) are rejected.
    assert!(matches!(host::begin_loopback_port("oauth/callback", 80), Err(Error::Invalid(_))));
    assert!(matches!(host::begin_loopback_port("oauth/callback", 1023), Err(Error::Invalid(_))));

    // Explicit unprivileged port uses `http://localhost:<port>/<path>`.
    let fixed = host::begin_loopback_port("oauth/callback", 3118).unwrap();
    assert_eq!(fixed.redirect_uri(), "http://localhost:3118/oauth/callback");

    // Port 0 behaves like `begin_loopback` (`http://127.0.0.1:<port>/<path>`).
    let ephemeral = host::begin_loopback_port("cb", 0).unwrap();
    assert!(ephemeral.redirect_uri().starts_with("http://127.0.0.1:"));

    // Limit of two concurrent listeners still applies across both APIs.
    assert!(matches!(host::begin_loopback_port("third", 3119), Err(Error::Invalid(_))));

    host.queue_loopback_query(Some("code=abc&state=xyz"));
    assert_eq!(fixed.wait(1000).unwrap().as_deref(), Some("code=abc&state=xyz"));
}
