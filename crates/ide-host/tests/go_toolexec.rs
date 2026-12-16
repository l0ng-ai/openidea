//! `openidea-server` as the `-toolexec` wrapper `go` runs for a Go source tree.

use std::path::Path;
use std::process::{Command, Output};

const FLAG: &str = "--openidea-go-toolexec";

/// A tool that prints its arguments and fails with code 3.
fn fake_tool(path: &Path) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, "#!/bin/sh\nprintf '%s\\n' \"$@\"\nexit 3\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(windows)]
    std::fs::write(path, "@echo off\r\necho %*\r\nexit /b 3\r\n").unwrap();
}

fn wrap(tree: &Path, sdk: &Path, tool: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_openidea-server")).arg(FLAG).args([tree, sdk, tool]).args(args).output().unwrap()
}

#[test]
fn go_toolexec_runs_the_sdk_tool_with_the_arguments_and_exit_code() {
    let tmp = tempfile::tempdir().unwrap();
    let tree = tmp.path().join("tree dir/pkg/tool");
    let sdk = tmp.path().join("sdk/pkg/tool");
    let name = if cfg!(windows) { "compile.cmd" } else { "compile" };
    fake_tool(&sdk.join("x").join(name));
    let args = ["--help", "--version", "-V=full"];
    let output = wrap(&tree, &sdk, &tree.join("x").join(name), &args);
    assert_eq!(output.status.code(), Some(3), "{output:?}");
    let printed = String::from_utf8(output.stdout).unwrap();
    assert_eq!(printed.split_whitespace().collect::<Vec<_>>(), args);

    // Anything that is not one of the tree's tools (`clang` under cgo) runs as it is.
    let other = tmp.path().join(if cfg!(windows) { "clang.cmd" } else { "clang" });
    fake_tool(&other);
    let output = wrap(&tree, &sdk, &other, &["-c"]);
    assert_eq!(output.status.code(), Some(3), "{output:?}");
    assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), "-c");
}

#[test]
fn go_toolexec_names_a_tool_the_sdk_lacks() {
    let tmp = tempfile::tempdir().unwrap();
    let tree = tmp.path().join("tree/pkg/tool");
    let sdk = tmp.path().join("sdk/pkg/tool");
    let output = wrap(&tree, &sdk, &tree.join("x").join("asm"), &["-V=full"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let error = String::from_utf8(output.stderr).unwrap();
    assert!(error.contains(&sdk.join("x").join("asm").display().to_string()), "{error}");
    assert!(error.contains(&sdk.display().to_string()), "{error}");
}
