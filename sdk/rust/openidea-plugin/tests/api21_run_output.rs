use openidea_plugin::{ConsoleLinkRule, Error, EventKind, host, mock::MockHost};

#[test]
fn run_output_subscription_requires_grant_and_console_links_check_declared_commands() {
    let mock = MockHost::install().with_capabilities(&[]);
    assert!(matches!(host::subscribe(EventKind::RunOutput), Err(Error::Denied(_))));
    assert!(matches!(host::set_console_links(&[ConsoleLinkRule::new("SQL", "open")]), Err(Error::Invalid(_))));

    let mock = mock.with_capabilities(&["run.output"]);
    host::subscribe(EventKind::RunOutput).unwrap();
    mock.on_own_command("open", |_| Ok(None));
    let rule = ConsoleLinkRule::new(r"SQL:\s+\w+", "open").tooltip("Jump").style("underline");
    host::set_console_links(std::slice::from_ref(&rule)).unwrap();
    assert_eq!(mock.console_links(), vec![rule]);
}
