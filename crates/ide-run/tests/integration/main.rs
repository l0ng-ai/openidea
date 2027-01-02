mod config;
mod detect;
mod dotnet;
mod dotnet_cli;
mod dotnet_tests_cli;
mod gradle_init_scripts;
mod import_jetbrains;
mod import_vscode;
#[cfg(unix)]
mod process;
mod run_trees;
#[cfg(unix)]
mod stop_group;
#[cfg(windows)]
mod stop_tree;
mod tomcat_artifact;
#[cfg(windows)]
mod windows_output;
