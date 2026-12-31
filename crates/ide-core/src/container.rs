//! A Docker toolchain's container: the docker CLI command line that runs one command of the
//! project in it, and the container's removal when that command is killed.
//!
//! The project folder is mounted at the path it has here (`/w/app` at `/w/app`), so the paths
//! CMake writes — `compile_commands.json`, the File API replies, the build directory — are the
//! ones this machine reads, and code insight needs no second mapping.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

/// The CLI chosen in Settings › Docker, and whether it is Podman, whatever its name.
pub static CHOSEN: RwLock<Option<(PathBuf, bool)>> = RwLock::new(None);

/// Whether `cli` is the chosen one, and then whether it is Podman.
pub fn chosen(cli: &Path) -> Option<bool> {
    CHOSEN.read().unwrap().as_ref().filter(|(chosen, _)| chosen == cli).map(|(_, podman)| *podman)
}

/// The Podman CLI, including `podman.exe` on Windows.
pub fn is_podman(cli: &Path) -> bool {
    chosen(cli).unwrap_or_else(|| cli.file_stem().is_some_and(|s| s.eq_ignore_ascii_case("podman")))
}

/// Docker provides its own init. Podman on Linux runs the separate `catatonit`, which may be
/// missing: `--init` would then fail. A Podman machine has it.
pub fn add_init(args: &mut Vec<String>, cli: &Path) {
    let missing = || {
        let folders = ["/usr/libexec/podman", "/usr/lib/podman", "/usr/local/libexec/podman", "/usr/local/lib/podman"];
        !folders.iter().any(|dir| Path::new(dir).join("catatonit").is_file())
            && crate::process::host_var_os("PATH")
                .is_none_or(|path| crate::process::find_executable("catatonit", &path).is_none())
    };
    if !(cfg!(target_os = "linux") && is_podman(cli) && missing()) {
        args.push("--init".into());
    }
}

/// Match the Dev Containers CLI on Linux without relabelling files in the project.
pub fn mount_project(args: &mut Vec<String>, cli: &Path, bind: String) {
    if cfg!(target_os = "linux") && is_podman(cli) {
        args.push("--security-opt=label=disable".into());
    }
    args.extend(["--volume".into(), bind]);
}

/// Rootless Podman needs the same user ID inside and outside to write to the bind mount, unless
/// the user's own `options` choose the user or the mapping: root would no longer be the host user.
pub fn add_user(args: &mut Vec<String>, cli: &Path, user: Option<(u32, u32)>, options: &[String]) {
    if let Some((uid, gid)) = user {
        if cfg!(target_os = "linux") && uid != 0 && is_podman(cli) {
            // Compose lacks --userns. Root in a rootless container maps to the host user.
            if args.first().is_some_and(|arg| arg == "compose") {
                return;
            }
            let chosen = ["--user", "--userns", "--uidmap", "--gidmap", "--subuidname", "--subgidname", "--pod"];
            let chosen = |o: &String| {
                (o.starts_with("-u") && !o.starts_with("--")) || chosen.contains(&o.split('=').next().unwrap_or(o))
            };
            if !options.iter().any(chosen) {
                args.push("--userns=keep-id".into());
            }
        }
        args.extend(["--user".into(), format!("{uid}:{gid}")]);
    }
}

/// One command, as the process layer runs it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Launched {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Kills what the command left running: the container keeps building when the CLI that
    /// started it is killed, as `docker run` dies with the CLI but the container does not.
    pub cleanup: Option<Box<Launched>>,
}

/// A container resolved for a project folder: the CLI, its own environment, and the options
/// every `docker run` of the project shares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContainerExec {
    cli: String,
    /// `docker run` options before the image: the mount and the user.
    run_args: Vec<String>,
    image: String,
    /// The CLI's environment (`DOCKER_HOST`), which the connection needs. Names here (`PATH`)
    /// differ from the container's, so those are passed by value, never from the CLI's.
    env: BTreeMap<String, String>,
}

impl ContainerExec {
    /// `cli` runs `image`; `root` is the project folder, mounted at the path it has here
    /// (`None` for a command that needs no project, such as a tool's `--version`);
    /// `run_options` are the toolchain's extra `docker run` options, already split into
    /// arguments; `user` is the `uid:gid` the container runs as, where this machine needs it.
    pub fn new(
        cli: impl Into<String>,
        root: Option<&Path>,
        image: impl Into<String>,
        run_options: &[String],
        user: Option<(u32, u32)>,
        env: BTreeMap<String, String>,
    ) -> Self {
        let cli = cli.into();
        let mut run_args = Vec::new();
        if let Some(root) = root {
            let root = root.to_string_lossy();
            mount_project(&mut run_args, Path::new(&cli), format!("{root}:{root}"));
        }
        add_user(&mut run_args, Path::new(&cli), user, run_options);
        // The toolchain's options last: they may add to what the mount needs.
        run_args.extend(run_options.iter().cloned());
        ContainerExec { cli, run_args, image: image.into(), env }
    }

    /// `<cli> stop <container>` as a shell line, for a stop command that runs on this machine:
    /// killing `docker run` leaves the container running, and `stop` lets the program shut down.
    pub fn stop_command(&self, container: &str) -> String {
        format!("{} stop {container}", shell_word(&self.cli))
    }

    /// [`command`](Self::command) for a program the user runs: it reads the console's input, and
    /// gets a terminal when the console emulates one (`tty`).
    pub fn run(
        &self,
        program: &str,
        args: &[String],
        cwd: &Path,
        name: &str,
        env: &BTreeMap<String, String>,
        tty: bool,
    ) -> Launched {
        let mut launched = self.command(program, args, cwd, name, env);
        let flags = std::iter::once("--interactive").chain(tty.then_some("--tty"));
        launched.args.splice(1..1, flags.map(String::from));
        launched
    }

    /// `program args` in `cwd` of a new container named `name`, with `env` in the container.
    /// The container is removed when it exits, and by the cleanup when it is killed.
    pub fn command(
        &self,
        program: &str,
        args: &[String],
        cwd: &Path,
        name: &str,
        env: &BTreeMap<String, String>,
    ) -> Launched {
        self.launch(program, args, cwd, name, env, true)
    }

    /// [`command`](Self::command) without `--init`, for a probe such as a tool's `--version`:
    /// nothing is left to reap, and an image without the program reports it in docker's words
    /// (`exec: "ninja": executable file not found in $PATH`) rather than tini's.
    pub fn probe(&self, program: &str, cwd: &Path, name: &str) -> Launched {
        self.launch(program, &["--version".into()], cwd, name, &BTreeMap::new(), false)
    }

    fn launch(
        &self,
        program: &str,
        args: &[String],
        cwd: &Path,
        name: &str,
        env: &BTreeMap<String, String>,
        init: bool,
    ) -> Launched {
        let mut out: Vec<String> = ["run", "--rm"].map(String::from).to_vec();
        if init {
            // PID 1 reaps what the build leaves behind; a probe has nothing to reap.
            add_init(&mut out, Path::new(&self.cli));
        }
        out.extend(self.run_args.iter().cloned());
        // After the toolchain's options: the folder and the program the build planned win.
        out.extend(["--name".to_owned(), name.to_owned(), "--workdir".to_owned(), cwd.to_string_lossy().into_owned()]);
        let mut cli_env = self.env.clone();
        for (key, value) in env {
            if key.eq_ignore_ascii_case("PATH") {
                // The image's own PATH finds its tools; this machine's looks for its own.
                continue;
            }
            if self.env.contains_key(key) {
                // The connection's variables: the CLI's own value differs.
                out.extend(["--env".into(), format!("{key}={value}")]);
            } else {
                // By name only: the value stays out of the command line echoed in the console.
                out.extend(["--env".into(), key.clone()]);
                cli_env.insert(key.clone(), value.clone());
            }
        }
        out.extend(["--entrypoint".to_owned(), program.to_owned(), self.image.clone()]);
        out.extend(args.iter().cloned());
        Launched { program: self.cli.clone(), args: out, env: cli_env, cleanup: Some(Box::new(self.cleanup(name))) }
    }

    /// Kills `name`'s container.
    fn cleanup(&self, name: &str) -> Launched {
        Launched {
            program: self.cli.clone(),
            args: vec!["rm".into(), "--force".into(), name.to_owned()],
            env: self.env.clone(),
            cleanup: None,
        }
    }
}

/// A container name no other build uses: Docker allows `[a-zA-Z0-9][a-zA-Z0-9_.-]*`.
pub fn unique_name() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    format!("openidea-build-{:x}-{}", secs & 0xff_ffff, COUNT.fetch_add(1, Ordering::Relaxed))
}

/// `word` for this machine's shell: the docker CLI found outside `PATH` (Docker.app's bundle)
/// may contain spaces.
fn shell_word(word: &str) -> String {
    if !word.contains(|c: char| c.is_whitespace() || "'\"$`\\&;|<>()*?#~".contains(c)) || word.is_empty() {
        word.to_owned()
    } else if cfg!(windows) {
        format!("\"{word}\"")
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exec() -> ContainerExec {
        ContainerExec::new(
            "/usr/bin/docker",
            Some(Path::new("/w/app")),
            "ubuntu:24.04",
            &["--network".to_owned(), "host".to_owned()],
            Some((501, 20)),
            [("DOCKER_HOST".to_owned(), "tcp://127.0.0.1:2375".to_owned()), ("PATH".to_owned(), "/usr/bin".to_owned())]
                .into_iter()
                .collect(),
        )
    }

    fn env() -> BTreeMap<String, String> {
        [("PATH".to_owned(), "/usr/local/bin:/usr/bin".to_owned()), ("CFLAGS".to_owned(), "-O1".to_owned())]
            .into_iter()
            .collect()
    }

    #[test]
    fn podman_adjusts_the_project_mount_and_user_only_on_linux() {
        let args =
            |root| ContainerExec::new("podman.exe", root, "image", &[], Some((1000, 1000)), BTreeMap::new()).run_args;
        assert!(!args(None).contains(&"--security-opt=label=disable".to_owned()));
        let mounted = args(Some(Path::new("/w")));
        for flag in ["--userns=keep-id", "--security-opt=label=disable"] {
            assert_eq!(mounted.contains(&flag.to_owned()), cfg!(target_os = "linux"));
        }
        assert!(mounted.ends_with(&["--user".into(), "1000:1000".into()]));
        for own in ["--user=root", "-u0", "--uidmap=+0:@1000:1", "--pod=dev"] {
            let exec = ContainerExec::new("podman", None, "i", &[own.into()], Some((1000, 1000)), BTreeMap::new());
            assert!(!exec.run_args.contains(&"--userns=keep-id".to_owned()), "{own}");
        }
    }

    #[test]
    fn the_command_mounts_the_project_at_its_own_path_and_runs_the_program_in_the_folder() {
        let launched = exec().command("cmake", &["--build".into(), "build".into()], Path::new("/w/app"), "n1", &env());
        assert_eq!(launched.program, "/usr/bin/docker");
        assert_eq!(
            launched.args,
            [
                "run",
                "--rm",
                "--init",
                "--volume",
                "/w/app:/w/app",
                "--user",
                "501:20",
                "--network",
                "host",
                "--name",
                "n1",
                "--workdir",
                "/w/app",
                "--env",
                "CFLAGS",
                "--entrypoint",
                "cmake",
                "ubuntu:24.04",
                "--build",
                "build",
            ]
            .map(String::from)
        );
        // Its other variables reach the CLI by name, and stay out of the echoed command line.
        assert_eq!(launched.env.get("CFLAGS").map(String::as_str), Some("-O1"));
        assert_eq!(launched.env.get("DOCKER_HOST").map(String::as_str), Some("tcp://127.0.0.1:2375"));
    }

    #[test]
    fn a_probe_runs_the_tool_without_an_init_process() {
        let exec = exec();
        let probe = exec.probe("ninja", Path::new("/w"), "probe");
        assert_eq!(probe.args[0], "run");
        assert!(!probe.args.contains(&"--init".to_owned()), "nothing is reaped: an image without the tool says so");
        // The image names the tool; the mount and the connection's own variables still apply.
        assert!(probe.args.contains(&"--volume".to_owned()));
        assert!(probe.args.contains(&"--entrypoint".to_owned()));
        assert_eq!(probe.args.last().unwrap(), "--version");
        assert_eq!(probe.env.get("DOCKER_HOST").map(String::as_str), Some("tcp://127.0.0.1:2375"));
    }

    #[test]
    fn a_program_the_user_runs_reads_the_console() {
        let run = |tty| exec().run("/w/app/build/app", &[], Path::new("/w/app"), "n1", &BTreeMap::new(), tty).args;
        assert_eq!(run(false)[..4], ["run", "--interactive", "--rm", "--init"]);
        assert_eq!(run(true)[..5], ["run", "--interactive", "--tty", "--rm", "--init"]);
        assert_eq!(exec().stop_command("n1"), "/usr/bin/docker stop n1");
    }

    #[test]
    fn a_killed_command_takes_its_container_with_it() {
        let launched = exec().command("cmake", &[], Path::new("/w/app"), "n1", &BTreeMap::new());
        let cleanup = launched.cleanup.expect("a container outlives its CLI");
        assert_eq!(cleanup.program, "/usr/bin/docker");
        assert_eq!(cleanup.args, ["rm", "--force", "n1"]);
        assert_eq!(cleanup.env, exec().env);
        assert!(cleanup.cleanup.is_none(), "nothing to undo for the cleanup itself");
    }

    #[test]
    fn without_a_user_option_the_image_user_owns_the_outputs() {
        let exec = ContainerExec::new("/usr/bin/docker", Some(Path::new("/w")), "img", &[], None, BTreeMap::new());
        let launched = exec.command("cmake", &[], Path::new("/w"), "n1", &BTreeMap::new());
        assert!(!launched.args.iter().any(|a| a == "--user"));
    }

    #[test]
    fn a_command_that_needs_no_project_mounts_nothing() {
        let exec = ContainerExec::new("/usr/bin/docker", None, "ubuntu:24.04", &[], None, BTreeMap::new());
        let launched = exec.command("cmake", &["--version".into()], Path::new("/"), "n1", &BTreeMap::new());
        assert!(!launched.args.iter().any(|a| a == "--volume"));
        assert_eq!(launched.args[..3], ["run", "--rm", "--init"]);
    }

    #[test]
    fn names_are_unique() {
        assert_ne!(unique_name(), unique_name());
    }
}
