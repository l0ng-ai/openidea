//! `Security.Auth.<id>` of the environment files, with the names IntelliJ's HTTP Client uses.

use crate::env::{Environments, Resolver};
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
}

#[derive(Clone)]
pub(super) enum Source {
    /// `"Type": "Mock"`: the token is in the configuration.
    Mock(String),
    Server(TokenRequest),
}

/// A request to the token endpoint. Two equal ones get the same token.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct TokenRequest {
    pub url: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub client_auth: ClientAuth,
    /// `grant_type`, `scope` and `Custom Request Parameters`.
    pub parameters: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub verify_certificate: bool,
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
            Source::Mock(_) => None,
            Source::Server(request) => Some(display_url(&request.url)),
        }
    }
}

/// `url` for a message: no user info, query or fragment, which can hold secrets.
pub(super) fn display_url(url: &str) -> String {
    match url.parse::<reqwest::Url>() {
        Ok(mut url) => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.into()
        }
        Err(_) => url.split(['?', '#']).next().unwrap_or_default().to_owned(),
    }
}

pub(super) fn failed(id: &str, message: impl std::fmt::Display) -> IdeError {
    IdeError::invalid(format!("auth configuration \"{id}\": {message}"))
}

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

    fn unknown(&self, name: &str, value: &str) -> IdeError {
        self.failed(format!("unknown \"{name}\": \"{value}\""))
    }

    /// `Custom Request Parameters` or `Custom Request Headers` for the token request:
    /// `{ "name": "value" | ["value", …] | { "Value": …, "Use": … } }`.
    fn custom(&self, name: &str) -> IdeResult<Vec<(String, String)>> {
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
                        None | Some("Everywhere" | "In Token Request") => {}
                        Some("In Auth Request") => continue,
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

/// The configuration `id` for a request run in `env`.
pub(super) fn resolve(envs: &Environments, env: Option<&str>, id: &str) -> IdeResult<AuthConfiguration> {
    let Some(values) = envs.auth_configuration(env, id) else {
        let place = match env {
            Some(env) => format!(" in environment \"{env}\""),
            None => " (no environment selected)".to_owned(),
        };
        return Err(IdeError::invalid(format!("no auth configuration \"{id}\"{place}")));
    };
    let fields = Fields { id, values, variables: Rc::new(envs.variables(env)) };
    let source = match fields.text("Type")?.as_deref() {
        Some("Mock") => Source::Mock(fields.required("Token")?),
        None | Some("OAuth2") => Source::Server(token_request(&fields, envs.verifies_certificate(env))?),
        Some(other) => return Err(fields.unknown("Type", other)),
    };
    Ok(AuthConfiguration { id: id.to_owned(), source })
}

fn token_request(fields: &Fields<'_>, verify_certificate: bool) -> IdeResult<TokenRequest> {
    let grant = fields.required("Grant Type")?;
    match grant.as_str() {
        "Client Credentials" => {}
        "Authorization Code" | "Device Authorization" | "Implicit" | "Password" => {
            return Err(fields.failed(format!("the \"{grant}\" grant type is not supported")));
        }
        _ => return Err(fields.unknown("Grant Type", &grant)),
    }
    // Ignoring these would send credentials or use a token the user did not ask for.
    for (name, unsupported) in [("Acquire Automatically", false), ("Use ID Token", true)] {
        if fields.values.get(name).and_then(Value::as_bool) == Some(unsupported) {
            return Err(fields.failed(format!("\"{name}\": {unsupported} is not supported")));
        }
    }
    let url = fields.required("Token URL")?;
    if !url.parse::<reqwest::Url>().is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
        return Err(fields.failed("\"Token URL\" is not a web address"));
    }
    let client_auth = match fields.text("Client Credentials")?.as_deref() {
        None | Some("basic") => ClientAuth::Basic,
        Some("in body") => ClientAuth::Body,
        Some("none") => ClientAuth::None,
        Some(other) => return Err(fields.unknown("Client Credentials", other)),
    };
    let client_secret = match client_auth {
        ClientAuth::None => None,
        ClientAuth::Body | ClientAuth::Basic => Some(fields.required("Client Secret")?),
    };
    let mut parameters = vec![("grant_type".to_owned(), "client_credentials".to_owned())];
    parameters.extend(fields.text("Scope")?.map(|scope| ("scope".to_owned(), scope)));
    parameters.extend(fields.custom("Custom Request Parameters")?);
    Ok(TokenRequest {
        url,
        client_id: fields.required("Client ID")?,
        client_secret,
        client_auth,
        parameters,
        headers: fields.custom("Custom Request Headers")?,
        verify_certificate,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Resolves `x` of environment `dev`, whose private file holds `private`.
    fn resolved(public: &str, private: &str) -> Result<TokenRequest, String> {
        let file = |x: &str| format!(r#"{{"dev":{{"clientSecret":"s3cret","Security":{{"Auth":{{"x":{x}}}}}}}}}"#);
        let envs = Environments::from_json(&file(public), &file(private)).unwrap();
        match resolve(&envs, Some("dev"), "x").map_err(|e| e.message)?.source {
            Source::Server(request) => Ok(request),
            Source::Mock(token) => Err(format!("mock {token}")),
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
        assert_eq!(
            request.parameters,
            [("grant_type", "client_credentials"), ("scope", "read write")].map(|(k, v)| (k.into(), v.into()))
        );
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
        assert_eq!(request.parameters[1..], pairs(&[("audience", "api"), ("resource", "a"), ("resource", "s3cret")]));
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
            (&format!(r#"{{{MINIMAL},"Use ID Token":true}}"#), r#""Use ID Token": true is not supported"#),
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
        let error = |env, id| resolve(&envs, env, id).err().unwrap().message;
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
            let Source::Mock(token) = resolve(&envs, env, "x").unwrap_or_else(|e| panic!("{}", e.message)).source
            else {
                panic!("not a mock");
            };
            assert_eq!(token, expected);
        }
    }

    #[test]
    fn addresses_in_messages_have_no_secrets() {
        assert_eq!(display_url("https://me:pw@a.test/token?key=1#f"), "https://a.test/token");
        assert_eq!(display_url("not a url?key=1"), "not a url");
    }
}
