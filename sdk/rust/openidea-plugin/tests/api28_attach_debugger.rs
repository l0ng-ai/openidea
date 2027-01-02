use openidea_plugin::{
    Debugger, Error, OutputMode, PluginExecutionConfiguration, PluginLaunchConfiguration, PluginRunConfiguration,
    RunAttachOptions, host, mock::MockHost,
};

#[test]
fn attach_debugger_records_the_call_and_refuses_foreign_stopped_and_invalid_calls() {
    let mock = MockHost::install().with_capabilities(&["process:java"]);
    mock.set_execution_configurations(vec![PluginExecutionConfiguration {
        launch: PluginLaunchConfiguration {
            config: PluginRunConfiguration {
                id: "spring".into(),
                name: "Spring Boot".into(),
                program: "java".into(),
                args: vec!["-jar".into(), "app.jar".into()],
                cwd: None,
                test: false,
                framework: None,
            },
            env: vec![],
            debugger: Some(Debugger::AttachChild { kind: "java".into(), command_contains: None }),
        },
        output_mode: OutputMode::Pipes,
    }]);

    let run_id = host::start_run("spring", &[], false).unwrap();
    let options = RunAttachOptions { timeout_ms: Some(30000), module: Some("src/main".into()) };
    host::attach_debugger(&run_id, "java", 8000, &options).unwrap();
    host::attach_debugger(&run_id, "python", 5678, &RunAttachOptions::default()).unwrap();
    host::attach_debugger(&run_id, "go", 2345, &RunAttachOptions { timeout_ms: Some(60000), module: None }).unwrap();
    assert_eq!(
        mock.attached_debuggers(),
        vec![
            (run_id.clone(), "java".to_owned(), 8000, options),
            (run_id.clone(), "python".to_owned(), 5678, RunAttachOptions::default()),
            (run_id.clone(), "go".to_owned(), 2345, RunAttachOptions { timeout_ms: Some(60000), module: None }),
        ]
    );

    assert!(matches!(
        host::attach_debugger("missing", "java", 8000, &RunAttachOptions::default()),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        host::attach_debugger(&run_id, "dotnet", 8000, &RunAttachOptions::default()),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(host::attach_debugger(&run_id, "java", 0, &RunAttachOptions::default()), Err(Error::Invalid(_))));
    assert!(matches!(
        host::attach_debugger(&run_id, "python", 5678, &RunAttachOptions { timeout_ms: Some(500), module: None }),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        host::attach_debugger(&run_id, "python", 5678, &RunAttachOptions { timeout_ms: Some(60001), module: None }),
        Err(Error::Invalid(_))
    ));
    for bad_module in ["", "/etc", "../outside", "C:\\repo"] {
        assert!(
            matches!(
                host::attach_debugger(
                    &run_id,
                    "java",
                    8000,
                    &RunAttachOptions { timeout_ms: None, module: Some(bad_module.into()) }
                ),
                Err(Error::Invalid(_))
            ),
            "{bad_module}"
        );
    }
    assert_eq!(mock.attached_debuggers().len(), 3);

    host::stop_run(&run_id).unwrap();
    assert!(matches!(
        host::attach_debugger(&run_id, "java", 8000, &RunAttachOptions::default()),
        Err(Error::NotFound(_))
    ));
}
