use openidea_plugin::{ai, mock::MockHost};

#[test]
fn ai_complete_requires_the_ai_complete_grant() {
    // Without the grant the host refuses before anything is sent.
    let mock = MockHost::install();
    assert!(matches!(
        ai::complete("svc", "model", ai::AiProtocol::ChatCompletions, "hello"),
        Err(openidea_plugin::Error::Denied(_))
    ));
    assert!(mock.ai_calls().is_empty());

    let mock = MockHost::install().with_capabilities(&["ai.complete"]);
    mock.set_ai_reply("answer");
    assert_eq!(ai::complete("svc", "model", ai::AiProtocol::ChatCompletions, "hello").unwrap(), "answer");
    let calls = mock.ai_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        (calls[0].service.as_str(), calls[0].model.as_str(), calls[0].prompt.as_str()),
        ("svc", "model", "hello")
    );

    // The grant is exact: another capability does not cover it.
    let mock = MockHost::install().with_capabilities(&["editor.read"]);
    assert!(matches!(
        ai::complete("svc", "model", ai::AiProtocol::ChatCompletions, "hello"),
        Err(openidea_plugin::Error::Denied(_))
    ));
    assert!(mock.ai_calls().is_empty());
}
