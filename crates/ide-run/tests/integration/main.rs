mod config;
mod detect;
mod dotnet;
mod dotnet_cli;
mod dotnet_tests_cli;
mod gradle_init_scripts;
mod import_jetbrains;
mod import_vscode;
mod launcher_shapes;
#[cfg(unix)]
mod process;
#[cfg(unix)]
mod stop_group;
#[cfg(windows)]
mod stop_tree;
mod tomcat_artifact;
#[cfg(windows)]
mod windows_output;
