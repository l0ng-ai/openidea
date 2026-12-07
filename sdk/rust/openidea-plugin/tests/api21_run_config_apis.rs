use openidea_plugin::{
    Debugger, Error, Event, EventKind, OutputMode, PluginExecutionConfiguration, PluginLaunchConfiguration,
    PluginRunConfiguration, RunConfigDraft, RunStarted, host, mock::MockHost,
};

#[test]
fn run_lifecycle_upsert_and_edit_dialog_work_in_mock() {
    let mock = MockHost::install().with_capabilities(&["process:java"]);
    host::subscribe(EventKind::RunStarted).unwrap();

    mock.set_execution_configurations(vec![PluginExecutionConfiguration {
        launch: PluginLaunchConfiguration {
            config: PluginRunConfiguration {
                id: "tomcat".into(),
                name: "Tomcat".into(),
                program: "java".into(),
                args: vec!["-version".into()],
                cwd: None,
                test: false,
                framework: None,
            },
            env: vec![],
            debugger: Some(Debugger::AttachChild { kind: "java".into(), command_contains: Some("Bootstrap".into()) }),
        },
        output_mode: OutputMode::Pipes,
    }]);

    let run_id = host::start_run("tomcat", &[], true).unwrap();
    host::stop_run(&run_id).unwrap();
    assert_eq!(mock.stopped_runs(), vec![run_id.clone()]);
    assert!(matches!(host::stop_run("missing"), Err(Error::NotFound(_))));

    let ev = Event::Other {
        kind: "run-started".into(),
        data: format!(r#"{{"id":"{run_id}","config":"tomcat","debug":true}}"#),
    };
    assert_eq!(ev.run_started(), Some(RunStarted { id: run_id, config: "tomcat".into(), debug: true }));

    let saved_id = host::upsert_run_configuration(&RunConfigDraft {
        id: None,
        type_id: "smart-tomcat-pro".into(),
        name: "My App".into(),
        command: None,
        args: vec![],
        cwd: None,
        env: vec![("PORT".into(), "8080".into())],
        params: vec![("serverName".into(), "Tomcat 10".into())],
        allow_parallel: false,
    })
    .unwrap();
    assert_eq!(mock.saved_run_configs().get(&saved_id).unwrap().name, "My App");

    host::open_edit_configurations(Some(&saved_id)).unwrap();
    host::open_edit_configurations(None).unwrap();
    assert_eq!(mock.opened_edit_configurations(), vec![Some(saved_id), None]);
}
