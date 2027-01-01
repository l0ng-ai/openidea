//! `Security.Auth.<id>` of the environment files, with the names IntelliJ's HTTP Client uses.

use crate::env::{Environments, Resolver};
use crate::oauth::display_url;
use ide_core::{IdeError, IdeResult};
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

/// How to get the token of one configuration, variables substituted. Holds secrets: neither
/// this nor [`TokenRequest`] implements `Debug`.
#[derive(Clone)]
pub struct AuthConfiguration {
    pub id: String,
    pub(super) source: Source,
    /// The request needs the ID token too.
    pub(super) needs_id: bool,
    /// `Use ID Token`.
    pub(super) use_id: bool,
}

#[derive(Clone)]
pub(super) enum Source {
    /// `"Type": "Mock"`: the tokens are in the configuration.
    Mock {
        access: String,
        id: Option<String>,
    },
    Server(Box<TokenRequest>),
}

/// How to get a token from a server. Two equal ones get the same token.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct TokenRequest {
    pub url: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub client_auth: ClientAuth,
    pub scope: Option<String>,
    /// `Custom Request Parameters` and `Custom Request Headers` of the requests to `url`.
    pub parameters: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub verify_certificate: bool,
    pub grant: Grant,
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) enum Grant {
    ClientCredentials,
    AuthorizationCode(SignIn),
}

/// The page a user signs in on, and where the browser goes from there.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct SignIn {
    pub url: String,
    /// `None`: any free port of the user's computer.
    pub redirect: Option<Redirect>,
    pub pkce: Pkce,
    /// `Custom Request Parameters` of the page.
    pub parameters: Vec<(String, String)>,
}

/// `Redirect URL`, an address on the user's computer.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct Redirect {
    pub url: String,
    pub port: u16,
    pub path: String,
}

/// `PKCE`, with a verifier of the user's own if they gave one.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) enum Pkce {
    Off,
    Plain(Option<String>),
    Sha256(Option<String>),
}

/// `Client Credentials`: where the client's id and secret go.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum ClientAuth {
    None,
    Body,
    Basic,
}

impl AuthConfiguration {
    /// The address the token comes from, without its query; `None` for a mock.
    pub fn token_url(&self) -> Option<String> {
        match &self.source {
            Source::Mock { .. } => None,
            Source::Server(request) => Some(display_url(&request.url)),
        }
    }
}

pub(super) fn failed(id: &str, message: impl std::fmt::Display) -> IdeError {
    IdeError::invalid(format!("auth configuration \"{id}\": {message}"))
}

const AUTH_REQUEST: &str = "In Auth Request";
const TOKEN_REQUEST: &str = "In Token Request";

/// The fields of one configuration.
struct Fields<'a> {
    id: &'a str,
    values: Map<String, Value>,
    variables: Rc<HashMap<String, String>>,
}

impl Fields<'_> {
    fn failed(&self, message: impl std::fmt::Display) -> IdeError {
        failed(self.id, message)
    }

    /// `text` with the variables of the environment substituted. Session, file and request
    /// variables differ between requests, and a token is shared by them.
    fn substitute(&self, text: &str) -> IdeResult<String> {
        let none = HashMap::new();
        let resolver = Resolver {
            overrides: &[],
            file_vars: &[],
            env: Rc::clone(&self.variables),
            globals: &none,
            request_vars: &none,
            env_first: true,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        let mut missing = BTreeSet::new();
        let value = resolver.substitute(text, &mut missing);
        if missing.is_empty() {
            return Ok(value);
        }
        let names: Vec<_> = missing.into_iter().collect();
        Err(self.failed(format!("unresolved variable(s): {}", names.join(", "))))
    }

    fn scalar(&self, name: &str, value: &Value) -> IdeResult<String> {
        match value {
            Value::String(text) => self.substitute(text),
            Value::Number(_) | Value::Bool(_) => Ok(value.to_string()),
            _ => Err(self.failed(format!("\"{name}\" must be a string"))),
        }
    }

    /// The field `name`; `None` when absent or empty.
    fn text(&self, name: &str) -> IdeResult<Option<String>> {
        match self.values.get(name) {
            None | Some(Value::Null) => Ok(None),
            Some(value) => Ok(Some(self.scalar(name, value)?).filter(|text| !text.is_empty())),
        }
    }

    fn required(&self, name: &str) -> IdeResult<String> {
        self.text(name)?.ok_or_else(|| self.failed(format!("\"{name}\" is missing")))
    }

    fn flag(&self, name: &str) -> IdeResult<Option<bool>> {
        match self.values.get(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Bool(value)) => Ok(Some(*value)),
            Some(_) => Err(self.failed(format!("\"{name}\" must be true or false"))),
        }
    }

    fn web_address(&self, name: &str) -> IdeResult<String> {
        let url = self.required(name)?;
        if url.parse::<reqwest::Url>().is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
            Ok(url)
        } else {
            Err(self.failed(format!("\"{name}\" is not a web address")))
        }
    }

    fn unknown(&self, name: &str, value: &str) -> IdeError {
        self.failed(format!("unknown \"{name}\": \"{value}\""))
    }

    /// `Custom Request Parameters` or `Custom Request Headers` of the request `place` (`Use`):
    /// `{ "name": "value" | ["value", …] | { "Value": …, "Use": … } }`.
    fn custom(&self, name: &str, place: &str) -> IdeResult<Vec<(String, String)>> {
        let entries = match self.values.get(name) {
            None | Some(Value::Null) => return Ok(Vec::new()),
            Some(Value::Object(entries)) => entries,
            Some(_) => return Err(self.failed(format!("\"{name}\" must be an object"))),
        };
        let mut out = Vec::new();
        for (key, entry) in entries {
            let value = match entry {
                Value::Object(entry) => {
                    match entry.get("Use").and_then(Value::as_str) {
                        None | Some("Everywhere") => {}
                        Some(used @ (AUTH_REQUEST | TOKEN_REQUEST)) if used == place => {}
                        Some(AUTH_REQUEST | TOKEN_REQUEST) => continue,
                        Some(other) => return Err(self.unknown("Use", other)),
                    }
                    entry.get("Value").ok_or_else(|| self.failed(format!("\"{key}\" has no \"Value\"")))?
                }
                value => value,
            };
            let values = value.as_array().map_or(std::slice::from_ref(value), Vec::as_slice);
            for value in values {
                out.push((key.clone(), self.scalar(key, value)?));
            }
        }
        Ok(out)
    }
}

/// The configuration `id` for a request run in `env`; `id_token`: the request refers to its ID token.
pub(super) fn resolve(
    envs: &Environments,
    env: Option<&str>,
    id: &str,
    id_token: bool,
) -> IdeResult<AuthConfiguration> {
    let Some(values) = envs.auth_configuration(env, id) else {
        let place = match env {
            Some(env) => format!(" in environment \"{env}\""),
            None => " (no environment selected)".to_owned(),
        };
        return Err(IdeError::invalid(format!("no auth configuration \"{id}\"{place}")));
    };
    let fields = Fields { id, values, variables: Rc::new(envs.variables(env)) };
    let use_id = fields.flag("Use ID Token")?.unwrap_or(false);
    let needs_id = id_token || use_id;
    let source = match fields.text("Type")?.as_deref() {
        Some("Mock") => Source::Mock {
            access: fields.required("Token")?,
            id: if needs_id { Some(fields.required("ID Token")?) } else { None },
        },
        None | Some("OAuth2") => Source::Server(Box::new(token_request(&fields, envs.verifies_certificate(env))?)),
        Some(other) => return Err(fields.unknown("Type", other)),
    };
    Ok(AuthConfiguration { id: id.to_owned(), source, needs_id, use_id })
}

fn token_request(fields: &Fields<'_>, verify_certificate: bool) -> IdeResult<TokenRequest> {
    let grant = match fields.required("Grant Type")?.as_str() {
        "Client Credentials" => Grant::ClientCredentials,
        "Authorization Code" => Grant::AuthorizationCode(sign_in(fields)?),
        grant @ ("Device Authorization" | "Implicit" | "Password") => {
            return Err(fields.failed(format!("the \"{grant}\" grant type is not supported")));
        }
        grant => return Err(fields.unknown("Grant Type", grant)),
    };
    // Ignoring it would send credentials the user did not ask to send.
    if fields.flag("Acquire Automatically")? == Some(false) {
        return Err(fields.failed("\"Acquire Automatically\": false is not supported"));
    }
    let url = fields.web_address("Token URL")?;
    let client_auth = match fields.text("Client Credentials")?.as_deref() {
        None | Some("basic") => ClientAuth::Basic,
        Some("in body") => ClientAuth::Body,
        Some("none") => ClientAuth::None,
        Some(other) => return Err(fields.unknown("Client Credentials", other)),
    };
    let (client_auth, client_secret) = match (client_auth, &grant) {
        (ClientAuth::None, _) => (ClientAuth::None, None),
        (_, Grant::ClientCredentials) => (client_auth, Some(fields.required("Client Secret")?)),
        // An app without a secret names itself in the body.
        (_, Grant::AuthorizationCode(_)) => match fields.text("Client Secret")? {
            Some(secret) => (client_auth, Some(secret)),
            None => (ClientAuth::None, None),
        },
    };
    Ok(TokenRequest {
        url,
        client_id: fields.required("Client ID")?,
        client_secret,
        client_auth,
        scope: fields.text("Scope")?,
        parameters: fields.custom("Custom Request Parameters", TOKEN_REQUEST)?,
        headers: fields.custom("Custom Request Headers", TOKEN_REQUEST)?,
        verify_certificate,
        grant,
    })
}

fn sign_in(fields: &Fields<'_>) -> IdeResult<SignIn> {
    Ok(SignIn {
        url: fields.web_address("Auth URL")?,
        redirect: fields.text("Redirect URL")?.map(|url| redirect(fields, url)).transpose()?,
        pkce: pkce(fields)?,
        parameters: fields.custom("Custom Request Parameters", AUTH_REQUEST)?,
    })
}

/// The user's own browser signs in, so the answer reaches only what listens on their computer.
fn redirect(fields: &Fields<'_>, url: String) -> IdeResult<Redirect> {
    let parsed = url.parse::<reqwest::Url>().ok().filter(|parsed| {
        parsed.scheme() == "http"
            && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            && parsed.query().is_none()
            && parsed.fragment().is_none()
    });
    let Some(parsed) = parsed else {
        return Err(fields.failed(
            "\"Redirect URL\" must be an http address of this computer, such as http://localhost:8080/callback",
        ));
    };
    Ok(Redirect { port: parsed.port_or_known_default().unwrap_or(80), path: parsed.path().to_owned(), url })
}

/// On unless the configuration says `false` (RFC 8252, 6).
fn pkce(fields: &Fields<'_>) -> IdeResult<Pkce> {
    const METHOD: &str = "Code Challenge Method";
    const VERIFIER: &str = "Code Verifier";
    let options = match fields.values.get("PKCE") {
        None | Some(Value::Null | Value::Bool(true)) => return Ok(Pkce::Sha256(None)),
        Some(Value::Bool(false)) => return Ok(Pkce::Off),
        Some(Value::Object(options)) => options,
        Some(_) => return Err(fields.failed("\"PKCE\" must be true, false or an object")),
    };
    let text = |name| options.get(name).map(|value| fields.scalar(name, value)).transpose();
    let verifier = text(VERIFIER)?.filter(|verifier| !verifier.is_empty());
    match text(METHOD)?.as_deref() {
        None | Some("SHA-256") => Ok(Pkce::Sha256(verifier)),
        Some("Plain") => Ok(Pkce::Plain(verifier)),
        Some(other) => Err(fields.unknown(METHOD, other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Resolves `x` of environment `dev`, whose private file holds `private`.
    fn resolved(public: &str, private: &str) -> Result<TokenRequest, String> {
        let file = |x: &str| format!(r#"{{"dev":{{"clientSecret":"s3cret","Security":{{"Auth":{{"x":{x}}}}}}}}}"#);
        let envs = Environments::from_json(&file(public), &file(private)).unwrap();
        match resolve(&envs, Some("dev"), "x", false).map_err(|e| e.message)?.source {
            Source::Server(request) => Ok(*request),
            Source::Mock { access, .. } => Err(format!("mock {access}")),
        }
    }

    const MINIMAL: &str = r#""Type":"OAuth2","Grant Type":"Client Credentials","Token URL":"https://a.test/token?k=v","Client ID":"me","Client Secret":"{{clientSecret}}""#;

    #[test]
    fn fields_of_the_private_file_complete_those_of_the_public_one() {
        let request = resolved(
            &format!(r#"{{{MINIMAL},"Client Secret":"public","Scope":"read write"}}"#),
            r#"{"Client Secret":"{{clientSecret}}","Client Credentials":"in body"}"#,
        )
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(request.url, "https://a.test/token?k=v");
        assert_eq!(request.client_id, "me");
        assert_eq!(request.client_secret.as_deref(), Some("s3cret"));
        assert!(request.client_auth == ClientAuth::Body);
        assert!(request.verify_certificate);
        assert_eq!(request.scope.as_deref(), Some("read write"));
    }

    #[test]
    fn custom_values_can_be_lists_and_name_their_request() {
        let request = resolved(
            &format!(
                r#"{{{MINIMAL},
                "Custom Request Parameters":{{
                    "audience":{{"Value":"api","Use":"In Token Request"}},
                    "prompt":{{"Value":"login","Use":"In Auth Request"}},
                    "resource":["a","{{{{clientSecret}}}}"]}},
                "Custom Request Headers":{{"X-Tenant":{{"Value":"t1","Use":"Everywhere"}},"X-Plain":"p"}}}}"#
            ),
            "{}",
        )
        .unwrap_or_else(|e| panic!("{e}"));
        let pairs = |list: &[(&str, &str)]| -> Vec<(String, String)> {
            list.iter().map(|&(k, v)| (k.into(), v.into())).collect()
        };
        assert_eq!(request.parameters, pairs(&[("audience", "api"), ("resource", "a"), ("resource", "s3cret")]));
        assert_eq!(request.headers, pairs(&[("X-Plain", "p"), ("X-Tenant", "t1")]));
    }

    #[test]
    fn errors_name_the_configuration_and_the_field() {
        for (fields, expected) in [
            (r#"{"Type":"Basic"}"#, r#"unknown "Type": "Basic""#),
            (r#"{"Type":"Mock"}"#, r#""Token" is missing"#),
            (r#"{"Type":"OAuth2"}"#, r#""Grant Type" is missing"#),
            (r#"{"Grant Type":"Implicit"}"#, r#"the "Implicit" grant type is not supported"#),
            (r#"{"Grant Type":"Magic"}"#, r#"unknown "Grant Type": "Magic""#),
            (r#"{"Grant Type":"Client Credentials"}"#, r#""Token URL" is missing"#),
            (r#"{"Grant Type":["Client Credentials"]}"#, r#""Grant Type" must be a string"#),
            (&format!(r#"{{{MINIMAL},"Token URL":"a.test/token"}}"#), r#""Token URL" is not a web address"#),
            (&format!(r#"{{{MINIMAL},"Client ID":""}}"#), r#""Client ID" is missing"#),
            (&format!(r#"{{{MINIMAL},"Client Secret":null}}"#), r#""Client Secret" is missing"#),
            (&format!(r#"{{{MINIMAL},"Client Secret":"{{{{nope}}}}"}}"#), "unresolved variable(s): nope"),
            (&format!(r#"{{{MINIMAL},"Client Credentials":"header"}}"#), r#"unknown "Client Credentials": "header""#),
            (
                &format!(r#"{{{MINIMAL},"Acquire Automatically":false}}"#),
                r#""Acquire Automatically": false is not supported"#,
            ),
            (&format!(r#"{{{MINIMAL},"Use ID Token":"yes"}}"#), r#""Use ID Token" must be true or false"#),
            (
                &format!(r#"{{{MINIMAL},"Custom Request Parameters":{{"a":{{"Value":"b","Use":"Never"}}}}}}"#),
                r#"unknown "Use": "Never""#,
            ),
        ] {
            let error = resolved(fields, "{}").err();
            assert_eq!(error, Some(format!("auth configuration \"x\": {expected}")), "{fields}");
        }
    }

    #[test]
    fn a_missing_configuration_says_where_it_was_looked_for() {
        let envs = Environments::from_json(r#"{"dev":{"Security":{"Auth":{"x":{"Type":"Mock"}}}}}"#, "").unwrap();
        let error = |env, id| resolve(&envs, env, id, false).err().unwrap().message;
        assert_eq!(error(Some("dev"), "y"), r#"no auth configuration "y" in environment "dev""#);
        assert_eq!(error(None, "x"), r#"no auth configuration "x" (no environment selected)"#);
    }

    #[test]
    fn shared_fields_apply_to_every_environment() {
        let envs = Environments::from_json(
            r#"{"$shared":{"Security":{"Auth":{"x":{"Type":"Mock","Token":"shared"}}}},
                "dev":{},"prod":{"Security":{"Auth":{"x":{"Token":"{{t}}"}}},"t":"prod"}}"#,
            "",
        )
        .unwrap();
        for (env, expected) in [(None, "shared"), (Some("dev"), "shared"), (Some("prod"), "prod")] {
            let source = resolve(&envs, env, "x", false).unwrap_or_else(|e| panic!("{}", e.message)).source;
            assert!(matches!(source, Source::Mock { access, .. } if access == expected));
        }
    }

    const SIGN_IN: &str = r#""Grant Type":"Authorization Code","Auth URL":"https://a.test/authorize","Token URL":"https://a.test/token","Client ID":"me""#;

    fn sign_in_of(more: &str) -> Result<SignIn, String> {
        match resolved(&format!("{{{SIGN_IN}{more}}}"), "{}")?.grant {
            Grant::AuthorizationCode(sign_in) => Ok(sign_in),
            Grant::ClientCredentials => panic!("not a sign-in"),
        }
    }

    #[test]
    fn a_sign_in_uses_pkce_unless_told_otherwise() {
        let pkce = |more| sign_in_of(more).unwrap_or_else(|e| panic!("{e}")).pkce;
        assert!(pkce("") == Pkce::Sha256(None));
        assert!(pkce(r#","PKCE":true"#) == Pkce::Sha256(None));
        assert!(pkce(r#","PKCE":false"#) == Pkce::Off);
        assert!(pkce(r#","PKCE":{"Code Challenge Method":"Plain"}"#) == Pkce::Plain(None));
        let own = r#","PKCE":{"Code Challenge Method":"SHA-256","Code Verifier":"{{clientSecret}}"}"#;
        assert!(pkce(own) == Pkce::Sha256(Some("s3cret".into())));
        for (more, expected) in [
            (r#","PKCE":"yes""#, r#""PKCE" must be true, false or an object"#),
            (r#","PKCE":{"Code Challenge Method":"MD5"}"#, r#"unknown "Code Challenge Method": "MD5""#),
        ] {
            assert_eq!(sign_in_of(more).err(), Some(format!("auth configuration \"x\": {expected}")));
        }
    }

    #[test]
    fn the_browser_can_only_come_back_to_this_computer() {
        let redirect = |url: &str| sign_in_of(&format!(r#","Redirect URL":"{url}""#)).map(|s| s.redirect.unwrap());
        for (url, port, path) in [
            ("http://localhost:8080/a/b", 8080, "/a/b"),
            ("http://127.0.0.1:1", 1, "/"),
            ("http://[::1]/cb", 80, "/cb"),
        ] {
            let redirect = redirect(url).unwrap_or_else(|e| panic!("{e}"));
            assert_eq!((redirect.url.as_str(), redirect.port, redirect.path.as_str()), (url, port, path));
        }
        for url in [
            "https://localhost:8080/cb",
            "https://app.example.com/callback",
            "http://localhost.evil.test/",
            "http://localhost:1/cb?a=b",
            "localhost:1/cb",
        ] {
            let error = redirect(url).err().unwrap();
            assert!(error.contains("must be an http address of this computer"), "{url}: {error}");
        }
        assert!(sign_in_of("").unwrap_or_else(|e| panic!("{e}")).redirect.is_none());
    }

    #[test]
    fn a_client_without_a_secret_is_a_public_one_only_when_a_user_signs_in() {
        let request = resolved(&format!("{{{SIGN_IN}}}"), "{}").unwrap_or_else(|e| panic!("{e}"));
        assert!(request.client_auth == ClientAuth::None && request.client_secret.is_none());
        let request =
            resolved(&format!(r#"{{{SIGN_IN},"Client Secret":"s"}}"#), "{}").unwrap_or_else(|e| panic!("{e}"));
        assert!(request.client_auth == ClientAuth::Basic && request.client_secret.is_some());
    }
}
