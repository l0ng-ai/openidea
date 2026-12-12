use openidea_plugin::mock::{MessageCall, MockHost};
use openidea_plugin::{NotificationLevel, host};

#[test]
fn message_records_each_level_without_a_capability() {
    let mock = MockHost::install().with_capabilities(&[]);
    let levels = [NotificationLevel::Info, NotificationLevel::Warning, NotificationLevel::Error];
    for level in levels {
        mock.answer_next_prompt(Some(&[]));
        host::message(level, "Save", "First line\nSecond line").unwrap();
    }
    assert_eq!(
        mock.message_calls(),
        levels
            .into_iter()
            .map(|level| MessageCall { level, title: "Save".into(), body: "First line\nSecond line".into() })
            .collect::<Vec<_>>()
    );
    assert!(mock.notifications().is_empty());
}

#[test]
fn dismissing_message_completes_successfully() {
    let mock = MockHost::install();
    mock.answer_next_prompt(None);
    host::message(NotificationLevel::Info, "Done", "Finished").unwrap();
    host::message(NotificationLevel::Warning, "Warning", "Unscripted prompts are dismissed").unwrap();
    assert_eq!(mock.message_calls().len(), 2);
}

#[test]
fn message_consumes_only_its_own_prompt_answer() {
    let mock = MockHost::install();
    mock.answer_next_prompt(Some(&[]));
    mock.answer_next_prompt(None);
    mock.answer_next_prompt(Some(&[]));
    host::message(NotificationLevel::Error, "Error", "Something failed").unwrap();
    assert!(!host::confirm("Continue?", "").unwrap());
    assert!(host::confirm("Continue?", "").unwrap());

    mock.answer_next_prompt(None);
    mock.answer_next_prompt(Some(&[]));
    host::message(NotificationLevel::Info, "Done", "").unwrap();
    assert!(host::confirm("Continue?", "").unwrap());
}
