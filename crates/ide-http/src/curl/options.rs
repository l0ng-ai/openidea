//! cURL's command-line options: which ones take a value, and clusters of short ones (`-sXPOST`).

/// The options of `args` in order as `(long name, value)`, flags with an empty value and URLs as
/// `url`. `None` when an option lacks its value.
pub(super) fn parse(args: &[String]) -> Option<Vec<(&str, &str)>> {
    let mut out = Vec::new();
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        if arg == "--" {
            out.extend(args.by_ref().map(|url| ("url", url)));
        } else if let Some(long) = arg.strip_prefix("--") {
            // cURL itself has no `--opt=value`, but it is often written.
            let (name, inline) = match long.split_once('=') {
                Some((name, value)) if LONG_WITH_VALUE.contains(&name) => (name, Some(value)),
                _ => (long, None),
            };
            let value = match inline {
                Some(value) => value,
                None if LONG_WITH_VALUE.contains(&name) => args.next()?,
                None => "",
            };
            out.push((name, value));
        } else if let Some(cluster) = arg.strip_prefix('-').filter(|c| !c.is_empty()) {
            for (i, flag) in cluster.char_indices() {
                if !SHORT_WITH_VALUE.contains(flag) {
                    out.push((long_name(flag), ""));
                    continue;
                }
                let rest = &cluster[i + flag.len_utf8()..];
                out.push((long_name(flag), if rest.is_empty() { args.next()? } else { rest }));
                break;
            }
        } else {
            out.push(("url", arg));
        }
    }
    Some(out)
}

/// The long name of a short option that says something about the request; empty for the others.
fn long_name(flag: char) -> &'static str {
    match flag {
        'A' => "user-agent",
        'b' => "cookie",
        'd' => "data",
        'e' => "referer",
        'F' => "form",
        'G' => "get",
        'H' => "header",
        'I' => "head",
        'T' => "upload-file",
        'r' => "range",
        'u' => "user",
        'X' => "request",
        ':' => "next",
        _ => "",
    }
}

const SHORT_WITH_VALUE: &str = "ACDEFHKPQTUXYbcdemortuwxyz";

/// From `curl --help all`, including options newer than the cURL most systems ship.
#[rustfmt::skip]
const LONG_WITH_VALUE: &[&str] = &[
    "abstract-unix-socket", "alt-svc", "aws-sigv4", "cacert", "capath", "cert", "cert-type", "ciphers", "config",
    "connect-timeout", "connect-to", "continue-at", "cookie", "cookie-jar", "create-file-mode", "crlfile", "curves",
    "data", "data-ascii", "data-binary", "data-raw", "data-urlencode", "delegation", "dns-interface",
    "dns-ipv4-addr", "dns-ipv6-addr", "dns-servers", "doh-url", "dump-header", "ech", "egd-file", "engine",
    "etag-compare", "etag-save", "expect100-timeout", "form", "form-string", "ftp-account",
    "ftp-alternative-to-user", "ftp-method", "ftp-port", "ftp-ssl-ccc-mode", "happy-eyeballs-timeout-ms",
    "haproxy-clientip", "header", "hostpubmd5", "hostpubsha256", "hsts", "interface", "ip-tos", "ipfs-gateway",
    "json", "keepalive-cnt", "keepalive-time", "key", "key-type", "knownhosts", "krb", "libcurl", "limit-rate",
    "local-port", "login-options", "mail-auth", "mail-from", "mail-rcpt", "max-filesize", "max-redirs", "max-time",
    "netrc-file", "noproxy", "oauth2-bearer", "output", "output-dir", "parallel-max", "parallel-max-host", "pass",
    "pinnedpubkey", "preproxy", "proto", "proto-default", "proto-redir", "proxy", "proxy-cacert", "proxy-capath",
    "proxy-cert", "proxy-cert-type", "proxy-ciphers", "proxy-crlfile", "proxy-header", "proxy-key",
    "proxy-key-type", "proxy-pass", "proxy-pinnedpubkey", "proxy-service-name", "proxy-tls13-ciphers",
    "proxy-tlsauthtype", "proxy-tlspassword", "proxy-tlsuser", "proxy-user", "proxy1.0", "pubkey", "quote",
    "random-file", "range", "rate", "referer", "request", "request-target", "resolve", "retry", "retry-delay",
    "retry-max-time", "sasl-authzid", "service-name", "sigalgs", "socks4", "socks4a", "socks5",
    "socks5-gssapi-service", "socks5-hostname", "speed-limit", "speed-time", "stderr", "telnet-option",
    "tftp-blksize", "time-cond", "tls-max", "tls13-ciphers", "tlsauthtype", "tlspassword", "tlsuser", "trace",
    "trace-ascii", "trace-config", "unix-socket", "upload-file", "upload-flags", "url", "url-query", "user",
    "user-agent", "variable", "vlan-priority", "write-out",
];

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn clusters_and_values() {
        let cases: &[(&str, &[(&str, &str)])] = &[
            ("-sX POST u", &[("", ""), ("request", "POST"), ("url", "u")]),
            ("-sXPUT u", &[("", ""), ("request", "PUT"), ("url", "u")]),
            ("-kd@f -I u", &[("", ""), ("data", "@f"), ("head", ""), ("url", "u")]),
            ("-D h.txt --dump-header h u", &[("", "h.txt"), ("dump-header", "h"), ("url", "u")]),
            ("-X=A u", &[("request", "=A"), ("url", "u")]),
            ("--url=u --compressed=x", &[("url", "u"), ("compressed=x", "")]),
            ("-d x -- -u", &[("data", "x"), ("url", "-u")]),
        ];
        for (args, options) in cases {
            let args: Vec<String> = args.split(' ').map(str::to_owned).collect();
            assert_eq!(parse(&args).as_deref(), Some(*options), "{args:?}");
        }
        assert_eq!(parse(&["-X".to_owned()]), None);
        assert_eq!(parse(&["--max-time".to_owned()]), None);
    }
}
