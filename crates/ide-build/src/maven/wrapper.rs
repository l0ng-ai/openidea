//! Generate Maven Wrapper: writes `mvnw`, `mvnw.cmd` and `.mvn/wrapper/…` into a project
//! by running the `wrapper:wrapper` goal — what IDEA's "Generate Maven Wrapper" does.

use super::MavenProject;
use crate::process;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::path::Path;

/// Runs `mvn -N <pinned maven-wrapper-plugin>:wrapper` in the project's directory so the
/// module gets the wrapper scripts and `.mvn/wrapper/maven-wrapper.properties`, and its
/// `mvnw` becomes the launcher later builds (and the tool window) use. The goal is given
/// by its coordinates through [`super::plugin_goal`], so a repository without the plugin
/// group's metadata — a private mirror, or offline — still resolves it. `repository` is
/// the local repository whose already-downloaded plugin versions are preferred.
pub fn generate_wrapper(
    root: &Path,
    project: &MavenProject,
    repository: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let goal = super::plugin_goal("wrapper:wrapper", repository, super::maven_version(&project.command));
    let mut args = vec!["-B".into(), "-N".into(), "-Dstyle.color=never".into()];
    args.extend(project.options.iter().cloned());
    args.push(goal);
    let output = process::run(&project.command, &args, &root.join(&project.dir), &project.env, cancel, |_, _| {})?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if !output.success {
        let tail =
            output.text.lines().rev().take(20).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        return Err(IdeError::unavailable(if tail.trim().is_empty() { "wrapper:wrapper failed".into() } else { tail }));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    /// A launcher that records its arguments and writes the wrapper files into the working
    /// directory (as the plugin writes them to the project base), or fails like a broken run.
    fn fake_maven(dir: &Path, fail: bool) -> PathBuf {
        let log = dir.join("args.txt");
        let (name, script) = if cfg!(windows) {
            let mut s = String::from("@echo off\r\n");
            s.push_str(&format!("> \"{}\" echo %*\r\n", log.display()));
            if fail {
                s.push_str("echo wrapper failed 1>&2\r\nexit /b 1\r\n");
            } else {
                s.push_str("> mvnw echo generated\r\n> mvnw.cmd echo generated\r\n");
            }
            ("mvn.cmd", s)
        } else {
            let mut s = String::from("#!/bin/sh\n");
            s.push_str(&format!("printf '%s\\n' \"$@\" > \"{}\"\n", log.display()));
            if fail {
                s.push_str("echo 'wrapper failed' >&2\nexit 1\n");
            } else {
                s.push_str("printf generated > mvnw\nprintf generated > mvnw.cmd\n");
            }
            ("mvn", s)
        };
        let path = dir.join(name);
        fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        path
    }

    #[test]
    fn runs_the_pinned_wrapper_goal_non_recursively() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let command = fake_maven(root, false);
        let project = MavenProject { command: command.to_string_lossy().into_owned(), ..Default::default() };
        generate_wrapper(root, &project, None, &CancellationToken::new()).unwrap();
        assert!(root.join("mvnw").is_file(), "the plugin's files land in the project");
        assert!(root.join("mvnw.cmd").is_file());
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(args.contains("-N"), "wrapper:wrapper runs on the one project: {args}");
        assert!(args.contains("-B"));
        assert!(args.contains("org.apache.maven.plugins:maven-wrapper-plugin:3.3.4:wrapper"), "{args}");
    }

    #[test]
    fn reports_the_tail_of_a_failed_run() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let project =
            MavenProject { command: fake_maven(root, true).to_string_lossy().into_owned(), ..Default::default() };
        let error = generate_wrapper(root, &project, None, &CancellationToken::new()).unwrap_err();
        assert!(error.message.contains("wrapper failed"), "{}", error.message);
        assert!(!root.join("mvnw").exists());
    }

    #[test]
    fn does_not_start_maven_when_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let project =
            MavenProject { command: fake_maven(root, false).to_string_lossy().into_owned(), ..Default::default() };
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(generate_wrapper(root, &project, None, &cancel).is_err());
        assert!(!root.join("args.txt").exists(), "the launcher never ran");
    }
}
