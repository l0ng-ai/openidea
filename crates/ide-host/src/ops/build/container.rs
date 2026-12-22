//! A Docker toolchain's commands: a CMake profile's configure, build, CTest and the programs
//! they produce run in a container of the toolchain's image, with the project folder mounted
//! at the path it has here. The File API replies, `compile_commands.json` and the built
//! binaries then keep the paths this machine reads, so code insight needs no mapping.
//!
//! The wrapping happens here and not in `ide-build`: a build plan stays a list of plain
//! commands, and only the IDE knows the toolchains, the Docker connections and where the
//! connections are stored.

use ide_build::compile::{BuildStep, Cleanup};
use ide_core::container::{ContainerExec, unique_name};
use ide_core::settings::{Settings, Toolchain};
use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::Path;

/// The containers of one project's builds, resolved once per toolchain name: a toolchain that
/// is not a Docker one, or none at all, builds on this machine.
pub(super) struct Containers<'a> {
    settings: &'a Settings,
    root: &'a Path,
    data_dir: &'a Path,
    resolved: BTreeMap<String, Option<ContainerExec>>,
}

impl<'a> Containers<'a> {
    pub fn new(settings: &'a Settings, root: &'a Path, data_dir: &'a Path) -> Self {
        Containers { settings, root, data_dir, resolved: BTreeMap::new() }
    }

    /// The container of the toolchain `name` (empty = the default one, the first), resolved on
    /// first use; `None` for a toolchain that builds on this machine.
    fn exec(&mut self, name: &str) -> IdeResult<Option<&ContainerExec>> {
        if let std::collections::btree_map::Entry::Vacant(entry) = self.resolved.entry(name.to_owned()) {
            let exec = super::cmake_container(self.settings, Some(name))?
                .map(|t| exec_for(t, Some(self.root), self.data_dir))
                .transpose()?;
            entry.insert(exec);
        }
        Ok(self.resolved.get(name).and_then(Option::as_ref))
    }

    /// Rewrites `step` into a local `docker run` of the command it runs.
    pub fn step(&mut self, step: &mut BuildStep, name: &str) -> IdeResult<()> {
        let Some(exec) = self.exec(name)? else { return Ok(()) };
        if step.program.is_empty() {
            return Ok(());
        }
        // The console echoes the `docker run` that really runs; the status bar keeps the short
        // form, where a launcher's dozen options would hide the command's name.
        let progress = step.progress_message();
        let launched = exec.command(&step.program, &step.args, &step.cwd, &unique_name(), &step.env);
        step.progress = Some(progress);
        step.program = launched.program;
        step.args = launched.args;
        step.env = launched.env;
        step.cleanup = launched.cleanup.map(|c| Cleanup { program: c.program, args: c.args, env: c.env });
        Ok(())
    }

    /// Rewrites `config` into a local `docker run` of the command it holds, stopped by
    /// removing the container: killing `docker run` alone would leave it running.
    pub fn config(&mut self, config: &mut RunConfig, name: &str) -> IdeResult<()> {
        if config.command.is_empty() {
            return Ok(());
        }
        let root = self.root;
        let Some(exec) = self.exec(name)? else { return Ok(()) };
        let cwd = ide_core::project_roots::resolve(root, config.cwd.as_deref().unwrap_or(Path::new("")));
        let container = unique_name();
        let launched = exec.command(&config.command, &config.args, &cwd, &container, &config.env);
        config.command = launched.program;
        config.args = launched.args;
        config.env = launched.env;
        config.extras.stop_command = Some(exec.remove_command(&container));
        Ok(())
    }
}

/// The container a toolchain's commands run in, for a check that needs no project mounted.
pub(super) fn toolchain_exec(toolchain: &Toolchain, data_dir: &Path) -> IdeResult<ContainerExec> {
    exec_for(toolchain, None, data_dir)
}

/// The docker CLI, its environment, and the mount and options every command of a project shares.
fn exec_for(toolchain: &Toolchain, root: Option<&Path>, data_dir: &Path) -> IdeResult<ContainerExec> {
    if toolchain.image.trim().is_empty() {
        return Err(IdeError::invalid(format!(
            "Toolchain '{}' has no Docker image: set one in Settings › Toolchains",
            toolchain.name
        )));
    }
    // The project is mounted at the path it has here and the commands run there, which needs the
    // path the CLI sees to be the one the container sees: true on Linux and macOS (colima, Docker
    // Desktop's own mounts), not on Windows, where `C:\proj` is not a Linux container's path.
    if cfg!(windows) {
        return Err(IdeError::invalid(format!(
            "Toolchain '{}' is a Docker toolchain, which needs a Linux or macOS host: a container cannot mount a Windows path at the path this machine uses",
            toolchain.name
        )));
    }
    let endpoint = endpoint(toolchain, data_dir)?;
    // The project is bind-mounted from this machine's daemon; a daemon elsewhere has no such path.
    if !ide_docker::endpoint_is_local(&endpoint)? {
        return Err(IdeError::invalid(format!(
            "Toolchain '{}' uses a Docker daemon on another machine: the project can only be mounted from a local one",
            toolchain.name
        )));
    }
    let cli = ide_docker::docker_executable().ok_or_else(|| {
        IdeError::unavailable("docker executable not found; install Docker and make sure it is on PATH")
    })?;
    Ok(ContainerExec::new(
        cli.to_string_lossy(),
        root,
        toolchain.image.trim(),
        &ide_run::import::split_args(toolchain.run_options.trim()),
        root.and_then(|r| owner(r, toolchain)),
        ide_docker::run_env(&endpoint),
    ))
}

/// The toolchain's Docker connection (Services tool window); none = the CLI's own daemon.
fn endpoint(toolchain: &Toolchain, data_dir: &Path) -> IdeResult<ide_docker::DockerEndpoint> {
    let id = toolchain.docker_connection.trim();
    if id.is_empty() {
        return Ok(ide_docker::DockerEndpoint::Default);
    }
    ide_docker::load_settings(data_dir).connections.into_iter().find(|c| c.id == id).map(|c| c.endpoint).ok_or_else(
        || {
            IdeError::not_found(format!(
                "Toolchain '{}' uses a Docker connection that no longer exists; choose one in Settings › Toolchains",
                toolchain.name
            ))
        },
    )
}

/// On Linux the container writes files as the project folder's owner, unless the toolchain keeps
/// the image's user. Docker Desktop and OrbStack map ownership themselves.
fn owner(root: &Path, toolchain: &Toolchain) -> Option<(u32, u32)> {
    #[cfg(target_os = "linux")]
    if !toolchain.image_user {
        use std::os::unix::fs::MetadataExt;
        return std::fs::metadata(root).ok().map(|m| (m.uid(), m.gid()));
    }
    let _ = (root, toolchain);
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::settings::ToolchainKind;

    fn docker() -> Toolchain {
        Toolchain {
            name: "Ubuntu".into(),
            kind: ToolchainKind::Docker,
            image: "ubuntu:24.04".into(),
            run_options: "--network host".into(),
            ..Default::default()
        }
    }

    fn settings(toolchains: Vec<Toolchain>) -> Settings {
        Settings { toolchains, ..Default::default() }
    }

    fn containers(settings: &Settings) -> Containers<'_> {
        Containers::new(settings, Path::new("/w/app"), Path::new("/data"))
    }

    fn step() -> BuildStep {
        BuildStep::cmake(
            "cmake",
            vec!["--build".into(), "build".into()],
            Path::new("/w/app").to_path_buf(),
            [("CFLAGS".to_owned(), "-O1".to_owned())].into_iter().collect(),
        )
    }

    /// A plan's step, as `name`'s toolchain runs it.
    fn wrapped(settings: &Settings, name: &str) -> IdeResult<BuildStep> {
        let mut step = step();
        containers(settings).step(&mut step, name)?;
        Ok(step)
    }

    fn container_of(args: &[String]) -> String {
        args[args.iter().position(|a| a == "--name").expect("a named container") + 1].clone()
    }

    #[test]
    fn a_docker_toolchain_runs_the_command_in_its_container() {
        let settings = settings(vec![docker()]);
        let step = wrapped(&settings, "").unwrap();
        let container = container_of(&step.args);
        assert!(step.program.ends_with("docker"), "{}", step.program);
        assert_eq!(
            step.args,
            [
                "run",
                "--rm",
                "--init",
                // The project, at the path it has here: the build's own output paths then match.
                "--volume",
                "/w/app:/w/app",
                "--network",
                "host",
                "--name",
                container.as_str(),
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
        // The console echoes what runs, launcher included: the container is never hidden.
        assert_eq!(
            step.display(),
            format!(
                "docker run --rm --init --volume /w/app:/w/app --network host --name {container} \
                 --workdir /w/app --env CFLAGS --entrypoint cmake ubuntu:24.04 --build build"
            )
        );
        assert_eq!(step.progress_message(), "cmake --build build", "the status bar keeps the command itself");
        assert_eq!(step.env.get("CFLAGS").map(String::as_str), Some("-O1"));
        assert_eq!(step.cleanup.as_ref().unwrap().args, ["rm", "--force", container.as_str()]);
    }

    #[test]
    fn a_host_toolchain_leaves_the_command_alone() {
        let system = settings(vec![Toolchain { name: "System".into(), ..Default::default() }]);
        assert_eq!(wrapped(&system, "").unwrap(), step());
        // The default toolchain is the first one; naming another keeps the build on this machine.
        let two = settings(vec![docker(), Toolchain { name: "Host".into(), ..Default::default() }]);
        assert_eq!(wrapped(&two, "Host").unwrap(), step());
    }

    #[test]
    fn a_docker_toolchain_without_an_image_cannot_build() {
        let mut toolchain = docker();
        toolchain.image.clear();
        let settings = settings(vec![toolchain]);
        let err = wrapped(&settings, "").unwrap_err();
        assert!(err.message.contains("no Docker image"), "{}", err.message);
    }

    #[test]
    fn a_toolchain_that_no_longer_exists_does_not_build_on_this_machine() {
        // Renaming or removing the profile's Docker toolchain must not silently fall back to
        // the first toolchain, which builds on this machine.
        let one = settings(vec![Toolchain { name: "System".into(), ..Default::default() }]);
        let err = wrapped(&one, "docker-loong64").unwrap_err();
        assert!(err.message.contains("'docker-loong64' no longer exists"), "{}", err.message);
        // Gone from an empty list too, where `find` has nothing to fall back to either.
        let empty = settings(vec![]);
        let err = wrapped(&empty, "docker-loong64").unwrap_err();
        assert!(err.message.contains("no longer exists"), "{}", err.message);
    }

    #[test]
    fn a_cmake_run_configuration_runs_in_the_container_and_is_stopped_there() {
        let settings = settings(vec![docker()]);
        let mut config = RunConfig {
            id: "cmake:profile:0:target:app".into(),
            name: "app".into(),
            kind: "cmake-application".into(),
            command: "/w/app/build/app".into(),
            args: Vec::new(),
            cwd: Some("/w/app/build".into()),
            env: [("APP_ENV".to_owned(), "production".to_owned())].into(),
            detected: true,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        containers(&settings).config(&mut config, "").unwrap();
        let container = container_of(&config.args);
        assert!(config.command.ends_with("docker"), "{}", config.command);
        assert_eq!(
            config.args,
            [
                "run",
                "--rm",
                "--init",
                "--volume",
                "/w/app:/w/app",
                "--network",
                "host",
                "--name",
                container.as_str(),
                "--workdir",
                // A folder of the project, mounted whole: the binary is where the profile built it.
                "/w/app/build",
                "--env",
                "APP_ENV",
                "--entrypoint",
                "/w/app/build/app",
                "ubuntu:24.04",
            ]
            .map(String::from)
        );
        assert_eq!(config.extras.stop_command, Some(format!("/usr/bin/docker rm --force {container}")));
    }
}
