//! Gives scripts without a jsconfig.json their host's globals (API 1.26), as a plugin for an
//! embedded script environment does.
use openidea_plugin::{Error, Invocation, Plugin, ScriptLibraries, host, register_plugin};

#[derive(Default)]
struct Scripts;

/// Copies the bundled declarations into the plugin's own directory, where it can update them.
fn declarations() -> Result<String, Error> {
    let path = format!("{}/host.d.ts", host::fs::plugin_dir()?);
    host::fs::write_file(&path, include_str!("../types/host.d.ts"))?;
    Ok(path)
}

impl Plugin for Scripts {
    fn run_command(&mut self, id: &str, inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        let project = inv.project().ok_or("no project")?;
        match id {
            "set" => {
                let types = declarations()?;
                let mut files = vec![types.clone()];
                files.extend(arg.unwrap_or_default().lines().map(str::to_owned));
                project.set_script_libraries(&ScriptLibraries {
                    files,
                    // No DOM: these scripts don't run in a browser.
                    lib: vec!["ES2020".into()],
                    shared_globals: true,
                })?;
                Ok(Some(types))
            }
            "clear" => project.set_script_libraries(&ScriptLibraries::default()).map(|()| None),
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(Scripts);
