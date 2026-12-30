use openidea_plugin::{ApiProvider, Error, Project, mock::MockHost};

const API: &str = "acme.orm.entities";

#[test]
fn calls_need_the_grant_and_an_installed_plugin() {
    let mock = MockHost::install().with_capabilities(&[]);
    let project = mock.project();
    let list = || project.call_plugin_api(API, "list", Some(r#"{"module":"app"}"#));
    // What a plugin with an optional dependency sees until the other one is installed.
    assert!(matches!(list(), Err(Error::NotFound(_))));

    mock.set_plugin_api(API, "list", Ok(r#"["User"]"#));
    assert!(matches!(list(), Err(Error::Denied(c)) if c == "plugin:acme.orm.entities"));
    assert!(mock.plugin_api_calls().is_empty());

    let mock = mock.with_capabilities(&["plugin:acme.orm.entities"]);
    assert_eq!(list().unwrap(), r#"["User"]"#);
    let calls = mock.plugin_api_calls();
    assert_eq!((calls[0].method.as_str(), calls[0].params.as_deref()), ("list", Some(r#"{"module":"app"}"#)));
    assert!(matches!(project.call_plugin_api(API, "drop", None), Err(Error::NotFound(_))));

    mock.set_plugin_api(API, "list", Err(Error::Invalid("unknown module".into())));
    assert!(matches!(list(), Err(Error::Invalid(m)) if m == "unknown module"));
    mock.set_restricted(true);
    assert!(matches!(list(), Err(Error::Denied(m)) if m == "project is not trusted"));
}

struct Entities;
impl ApiProvider for Entities {
    fn call_api(
        &mut self,
        project: &Project,
        caller: &str,
        _api: &str,
        method: &str,
        _params: Option<&str>,
    ) -> Result<String, Error> {
        match method {
            "root" => Ok(format!("{:?}", format!("{caller} {}", project.root()?))),
            other => Err(Error::NotFound(other.into())),
        }
    }
}

#[test]
fn a_provider_is_tested_with_the_mock_project() {
    let mock = MockHost::install();
    let answer = Entities.call_api(&mock.project(), "acme.jpql", API, "root", None);
    assert_eq!(answer.unwrap(), r#""acme.jpql /project""#);
}
