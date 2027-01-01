use openidea_plugin::{
    Error, ExecutionConfigurations, Invocation, OutputMode, Plugin, PluginExecutionConfiguration,
    PluginLaunchConfiguration, PluginRunConfiguration, host, register_plugin,
};

struct RunRefreshFixture {
    targets: Vec<String>,
    reentrant_rejected: bool,
}

impl Default for RunRefreshFixture {
    fn default() -> Self {
        Self { targets: vec!["initial".into()], reentrant_rejected: false }
    }
}

impl Plugin for RunRefreshFixture {
    fn run_command(&mut self, id: &str, inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "set-targets" => {
                self.targets =
                    arg.unwrap_or("").split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect();
                let project = inv.project();
                host::refresh_run_configurations(project.as_ref())?;
                Ok(None)
            }
            "refresh-none" => {
                host::refresh_run_configurations(None)?;
                Ok(None)
            }
            "reentrant-status" => Ok(Some(if self.reentrant_rejected { "rejected" } else { "not-tested" }.into())),
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

impl ExecutionConfigurations for RunRefreshFixture {
    fn execution_configurations(&mut self, _root: &str) -> Vec<PluginExecutionConfiguration> {
        let res = host::refresh_run_configurations(None);
        self.reentrant_rejected = matches!(res, Err(Error::Invalid(_)));
        self.targets
            .iter()
            .map(|target| PluginExecutionConfiguration {
                launch: PluginLaunchConfiguration {
                    config: PluginRunConfiguration {
                        id: target.clone(),
                        name: format!("Target {target}"),
                        program: "refresh-tool".into(),
                        args: vec![target.clone()],
                        ..Default::default()
                    },
                    env: Vec::new(),
                    debugger: None,
                },
                output_mode: OutputMode::Pipes,
            })
            .collect()
    }
}

register_plugin!(RunRefreshFixture, execution_configurations);
