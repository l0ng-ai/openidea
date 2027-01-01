//! Dev container transport of remote development: the Dev Containers CLI (`devcontainer up`)
//! builds or starts the container of a local folder, then `openidea-server --stdio` runs in it
//! through `docker exec`, installed there the way it is in a WSL distribution.
//!
//! The container id, user and folder come from the CLI's output, are checked, and only ever
//! reach `docker exec` as separate arguments; only fixed scripts reach `sh -c`.
//!
//! A forwarded port is a local listener whose every connection runs
//! `openidea-server --connect localhost <port>` in the container and pipes through it: the
//! container's own network is reached the same way on every Docker setup.
//!
//! For a project opened over SSH the host does all of this: see [`ide_host::devcontainer_ssh`].

use crate::remote_dev::{Progress, RemoteStage, SERVER_BIN};
use crate::remote_wsl::{Tail, upload};
use ide_core::{IdeError, IdeResult};
use ide_host::devcontainer::{AttachedContainer, exec_failure, probe, server_args, sh};
use ide_host::devcontainer_ssh::{MODE, OPEN_TIMEOUT, Opened, Request, Step};
use ide_jsonrpc::{Handler, Peer};
use ide_remote::container_tunnel::Exec;
use ide_remote::devcontainer::{self, Target, UP_TIMEOUT, Up};
use ide_remote::server_install::{install_script, next_marked, version_dir};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

/// `devcontainer up` for `folder` (with configuration `config`, relative to it; empty = the
/// default one). Its log goes to `tail` and the IDE log.
async fn up(data_dir: PathBuf, cli: Command, docker: &Path, folder: &Path, config: &str, tail: &Tail) -> IdeResult<Up> {
    let (docker, target, tail) = (docker.to_owned(), Target::relative(folder, config), tail.clone());
    let config = config.to_owned();
    let cancel = ide_core::CancellationToken::new();
    // This future dropped (the command was cancelled): the CLI stops with it. A superseded
    // attempt is not dropped and runs on; Reopen in Container is not held to one start per folder.
    let _stop = cancel.clone().drop_guard();
    tokio::task::spawn_blocking(move || {
        let endpoint = ide_docker::DockerEndpoint::Default;
        ide_host::devcontainer_built::remember_built(&data_dir, &endpoint, target.folder(), &config, || {
            let key = ide_host::ops::devcontainer::project_override_key(target.folder(), &config);
            let home = ide_host::devcontainer_storage::saved_home(&data_dir, &key)
                .map_err(|e| IdeError::internal(e.to_string()))?;
            let mounts = match &home {
                Some(home) => ide_host::ops::devcontainer::prepare_storage(&key, &endpoint, home)?,
                None => Vec::new(),
            };
            let up = devcontainer::up(
                cli,
                &docker,
                &target,
                &mounts.iter().map(String::as_str).collect::<Vec<_>>(),
                UP_TIMEOUT,
                &mut |line| {
                    tracing::info!(target: "devcontainer", "{line}");
                    tail.push(line.to_owned());
                },
                &cancel,
            )?;
            if home.is_some() {
                ide_docker::managed_volumes::ensure_writable(
                    &endpoint,
                    &up.container,
                    Some(&up.user),
                    |identity, mounts| ide_host::devcontainer_storage::verified_owner(&key, identity, mounts),
                )?;
            }
            Ok(up)
        })
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Makes sure this version of the server is installed in the container; returns its path there.
async fn ensure_server(
    state: &crate::state::AppState,
    docker: &Path,
    up: &Up,
    progress: &Arc<Progress>,
) -> IdeResult<String> {
    use crate::remote_dev::{LocalServer, local_server, platform};
    progress(RemoteStage::Checking, None);
    let version = env!("CARGO_PKG_VERSION");
    let probe = probe(docker, up, version).await?;
    let (os, arch) = platform(&probe.uname);
    if os != "linux" {
        return Err(IdeError::unavailable(format!("the dev container reports {os} instead of linux")));
    }
    let (local, build) = match local_server(state, version, &os, &arch, &probe.installed, progress.clone()).await? {
        LocalServer::Installed(bin) => return Ok(bin),
        LocalServer::Binary { path, build, .. } => (path, build),
    };
    if let Some(bin) = probe.installed.iter().find(|b| b.ends_with(&format!("/{build}/{SERVER_BIN}"))) {
        return Ok(bin.clone());
    }
    install(docker, up, &version_dir(&probe.home, version), &build, &local, progress).await
}

/// Copies the server at `local` into `<version_dir>/<build>/openidea-server` in the container and
/// removes the other builds of the version. Returns the installed path.
async fn install(
    docker: &Path,
    up: &Up,
    version_dir: &str,
    build: &str,
    local: &Path,
    progress: &Arc<Progress>,
) -> IdeResult<String> {
    progress(RemoteStage::Uploading, Some(0.0));
    let data = tokio::fs::read(local).await?;
    let build_dir = format!("{version_dir}/{build}");
    let cmd = sh(docker, up, &install_script(), &[&build_dir, version_dir, build], true);
    let out = upload(cmd, "docker", &data, progress)
        .await
        .map_err(|_| IdeError::unavailable(format!("installing {SERVER_BIN} in the dev container timed out")))??;
    if out.status.success() { Ok(format!("{build_dir}/{SERVER_BIN}")) } else { Err(exec_failure(&out)) }
}

/// Opens the dev container of an SSH project. `server` on the host starts it with the host's Docker
/// and Dev Containers CLI and becomes its backend, all on one channel of the session.
pub(crate) async fn connect_over_ssh(
    session: &Arc<ide_ssh::Session>,
    host: &str,
    server: &str,
    request: &Request,
    handler: Arc<dyn Handler>,
    tail: &Tail,
    progress: &Arc<Progress>,
) -> IdeResult<(Peer, Opened, Exec)> {
    let args = [MODE.to_owned(), serde_json::to_string(request).map_err(|e| IdeError::internal(e.to_string()))?];
    let line = ide_ssh::shell::command_line(None, &Default::default(), server, &args);
    let stream = tokio::time::timeout(crate::remote_dev::OPEN_TIMEOUT, session.exec_stream(&format!("{line} 2>&1")))
        .await
        .map_err(crate::remote_dev::open_timeout)?
        .map_err(|_| connection_lost(host))?;
    let (reader, writer) = tokio::io::split(stream);
    let mut reader = tokio::io::BufReader::new(reader);
    let opened = tokio::time::timeout(OPEN_TIMEOUT, async {
        let log = |line: &str| tracing::info!(target: "devcontainer", "{host}: {line}");
        if next_marked(&mut reader, log).await.is_none() {
            return Err(if session.is_closed() {
                connection_lost(host)
            } else {
                IdeError::unavailable(format!(
                    "openidea-server on {host} is older and cannot open dev containers. Connect once with this computer online to update it."
                ))
            });
        }
        let step = next_marked(&mut reader, log).await;
        match step.and_then(|step| serde_json::from_str(&step).ok()) {
            Some(Step::Opened(opened)) => Ok(opened),
            Some(Step::Failed { message }) => Err(IdeError::unavailable(message)),
            // The host always says why it stops; silence is a connection that ended, or a server killed.
            None => Err(connection_lost(host)),
        }
    })
    .await
    .map_err(|_| IdeError::unavailable(format!("The dev container on {host} did not start in time.")))??;
    // These reach commands on the host again.
    opened.up.validate()?;
    progress(RemoteStage::Starting, None);
    let output = tail.clone();
    let peer = Peer::connect_with_output(reader, writer, handler, move |line| output.push(line));
    let exec = Exec::over_ssh(session.clone(), server, opened.up.clone(), opened.socket.clone()).await;
    Ok((peer, opened, exec))
}

pub(crate) fn connection_lost(host: &str) -> IdeError {
    IdeError::unavailable(format!("The connection to {host} was lost while the dev container was opening."))
}

/// Opens the dev container of local `folder`: starts it with the CLI, installs and starts the
/// server in it. Returns the connection, the project folder in the container, how to run the
/// server there and the mark of the container as open in a window.
pub(crate) async fn connect(
    state: &crate::state::AppState,
    folder: &str,
    config: &str,
    replace: bool,
    handler: Arc<dyn Handler>,
    tail: &Tail,
    progress: &Arc<Progress>,
) -> IdeResult<(Peer, String, Exec, AttachedContainer)> {
    let local = PathBuf::from(folder);
    // `devcontainer up` runs the project's code on this machine (`initializeCommand`, the build).
    if !state.host.trust.trusted(&local).unwrap_or(false) {
        return Err(IdeError::unavailable(format!(
            "Trust {} before reopening it in a container: building it runs the project's commands.",
            local.display()
        )));
    }
    if ide_workspace::devcontainer::find(&local).is_none() && config.trim().is_empty() {
        return Err(IdeError::not_found(format!("{} has no devcontainer.json", local.display())));
    }
    progress(RemoteStage::Container, None);
    // The folder is bind-mounted: the daemon has to see this machine's files.
    let (docker, is_local) = tokio::task::spawn_blocking(ide_docker::devcontainer_cli)
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
    if !is_local {
        return Err(IdeError::unavailable(
            "The Docker daemon of the current context is not on this machine; dev containers need a local one.",
        ));
    }
    let data = state.host.local_data_dir.clone();
    let downloads = state.host.tool_downloads();
    let cli = tokio::task::spawn_blocking(move || ide_host::devcontainer::cli(&data, downloads))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
    let up = up(state.host.local_data_dir.clone(), cli, &docker, &local, config, tail).await?;
    // The MCP tools and a rebuild leave this container alone from here on.
    let attached = state.host.dev_containers_attached.hold(&up.container);
    {
        let local_data = state.host.local_data_dir.clone();
        let local_folder = local.clone();
        let cfg = config.to_owned();
        let cid = up.container.clone();
        match tokio::task::spawn_blocking(move || {
            ide_host::ops::devcontainer::apply_saved_override(
                &local_data,
                &ide_docker::DockerEndpoint::Default,
                &local_folder,
                &cfg,
                &cid,
            )
        })
        .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => {
                tracing::warn!(%error, container = %up.container, "failed to re-apply saved dev container resource limits");
            }
            Err(error) => {
                tracing::warn!(%error, container = %up.container, "re-applying saved dev container resource limits panicked");
            }
        }
    }
    let bin = ensure_server(state, &docker, &up, progress).await?;
    progress(RemoteStage::Starting, None);
    let peer = spawn(&docker, &up, &bin, replace, handler, tail)?;
    let folder = up.folder.clone();
    Ok((peer, folder, Exec::new(docker, up, bin), attached))
}

fn spawn(docker: &Path, up: &Up, bin: &str, replace: bool, handler: Arc<dyn Handler>, tail: &Tail) -> IdeResult<Peer> {
    let tail = tail.clone();
    let program = docker.to_string_lossy();
    Peer::spawn(
        &program,
        &server_args(up, bin, replace),
        &std::env::temp_dir(),
        &[],
        handler,
        Box::new(move |l| tail.push(l)),
    )
    .map_err(|e| IdeError::unavailable(format!("cannot start docker: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_remote::container_tunnel::Tunnel;
    use std::time::Duration;

    const ID: &str = "3f1c2b9a7d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8";

    /// What opening an SSH project's container comes to when the host runs `script`.
    #[cfg(unix)]
    async fn opened_by(script: &'static str) -> Result<String, String> {
        let tmp = tempfile::tempdir().unwrap();
        let port = ide_ssh::testing::sshd_with_process(tmp.path().to_owned(), move |_| {
            let mut command = tokio::process::Command::new("sh");
            command.args(["-c", script]);
            Some(command)
        });
        let target = ide_ssh::SshTarget {
            host: "127.0.0.1".into(),
            port: Some(port.await),
            user: "dev".into(),
            auth: ide_core::remote_settings::SshAuth::Password,
            ..Default::default()
        };
        let files = ide_ssh::SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None };
        let Err(ide_ssh::ConnectError::UnknownHostKey(key)) =
            ide_ssh::Session::connect(&target, Some("secret"), &files).await
        else {
            panic!("the host is known")
        };
        key.trust(&files.known_hosts).unwrap();
        let session = Arc::new(ide_ssh::Session::connect(&target, Some("secret"), &files).await.ok().unwrap());
        let request = Request { folder: "/srv/app".into(), config: String::new(), replace: false, reattach: None };
        let progress: Arc<Progress> = Arc::new(|_, _| {});
        connect_over_ssh(&session, "box", "server", &request, Arc::new(Silent), &Tail::default(), &progress)
            .await
            .map(|(_, opened, _)| opened.up.folder)
            .map_err(|e| e.message)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn what_a_login_shell_prints_is_not_the_hosts_answer() {
        let opened = r#"printf 'Disk usage:\nusage:\nReady'; printf '\n__OPENIDEA_PROBE__\n'; echo 'a log line'
printf '\n__OPENIDEA_PROBE__%s\n' '{"step":"opened","up":{"container":"0123456789ab","user":"dev","folder":"/w"},"ports":[],"socket":"/s"}'
exec cat"#;
        assert_eq!(opened_by(opened).await.unwrap(), "/w");
        let older = opened_by("echo 'Welcome'; echo 'openidea-server, options:' >&2; exit 2").await.unwrap_err();
        assert!(older.contains("is older"), "{older}");
        let killed = opened_by("printf '\\n__OPENIDEA_PROBE__\\n'; exit 137").await.unwrap_err();
        assert!(killed.contains("was lost"), "{killed}");
    }

    /// A stand-in for the Dev Containers CLI that checks its arguments and answers like the real one.
    #[cfg(unix)]
    #[tokio::test]
    async fn runs_up_for_the_folder_and_reads_its_result() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("my app");
        let cli = dir.path().join("devcontainer");
        let script = format!(
            r#"#!/bin/sh
[ "$1 $2 $3" = "up --workspace-folder {folder}" ] || {{ echo "unexpected arguments: $*" >&2; exit 2; }}
[ "$4 $5" = "--config {folder}/.devcontainer/python/devcontainer.json" ] || {{ echo "no config: $*" >&2; exit 2; }}
[ "$6 $7" = "--docker-path /usr/bin/docker" ] || {{ echo "no docker path: $*" >&2; exit 2; }}
echo "[1 ms] building" >&2
echo '{{"outcome":"success","containerId":"{ID}","remoteUser":"vscode","remoteWorkspaceFolder":"/workspaces/my app"}}'
"#,
            folder = folder.display()
        );
        std::fs::write(&cli, script).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tail = Tail::default();
        let config = ".devcontainer/python/devcontainer.json";
        let up = up(dir.path().join("data"), Command::new(&cli), Path::new("/usr/bin/docker"), &folder, config, &tail)
            .await
            .unwrap_or_else(|e| {
                panic!("{e:?}; the CLI said: {}", tail.text());
            });
        assert_eq!(up.folder, "/workspaces/my app");
        assert_eq!(tail.text(), "[1 ms] building");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_up_shows_the_cli_log() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("devcontainer");
        std::fs::write(&cli, "#!/bin/sh\necho 'Error: Dockerfile not found' >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let err =
            up(dir.path().join("data"), Command::new(&cli), Path::new("docker"), dir.path(), "", &Tail::default())
                .await
                .unwrap_err();
        assert!(err.message.contains("Dockerfile not found"), "{}", err.message);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_exit_never_connects_even_with_a_success_result() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("devcontainer");
        let output =
            format!(r#"{{"outcome":"success","containerId":"{ID}","remoteUser":"root","remoteWorkspaceFolder":"/w"}}"#);
        std::fs::write(&cli, format!("#!/bin/sh\ncat <<'RESULT'\n{output}\nRESULT\nexit 1\n")).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let err =
            up(dir.path().join("data"), Command::new(&cli), Path::new("docker"), dir.path(), "", &Tail::default())
                .await
                .unwrap_err();
        assert!(err.message.contains("exited with"), "{}", err.message);
    }

    struct Silent;
    impl Handler for Silent {
        fn on_notification(&self, _: &str, _: serde_json::Value) {}
        fn on_request(&self, method: &str, _: serde_json::Value) -> Result<serde_json::Value, (i64, String)> {
            Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, method.to_owned()))
        }
    }

    fn docker_sh(docker: &Path, container: &str, script: &str) -> String {
        let out = std::process::Command::new(docker).args(["exec", container, "sh", "-c", script]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    /// Against a real daemon and the real Dev Containers CLI (`devcontainer` on `PATH`).
    /// `OPENIDEA_DOCKER_TEST_DIR` names a folder the daemon can bind-mount at the same path, and
    /// `OPENIDEA_SERVER_BIN` an `openidea-server` built for the container's platform.
    #[tokio::test]
    #[ignore = "requires Docker, the Dev Containers CLI, OPENIDEA_DOCKER_TEST_DIR and OPENIDEA_SERVER_BIN"]
    async fn opens_a_real_dev_container() {
        use serde_json::{Value, json};

        let base = PathBuf::from(std::env::var("OPENIDEA_DOCKER_TEST_DIR").expect("OPENIDEA_DOCKER_TEST_DIR"));
        let server = PathBuf::from(std::env::var("OPENIDEA_SERVER_BIN").expect("OPENIDEA_SERVER_BIN"));
        let workspace = tempfile::Builder::new().prefix("openidea-devcontainer-").tempdir_in(base).unwrap();
        let root = workspace.path();
        std::fs::create_dir_all(root.join(".devcontainer")).unwrap();
        std::fs::write(
            root.join(".devcontainer/devcontainer.json"),
            r#"{
  // The CLI runs it once; the server must not run it again.
  "image": "debian:bookworm-slim",
  "postStartCommand": "date +%s%N >> /tmp/post-start",
  "remoteEnv": { "FROM_DEVCONTAINER": "yes" }
}"#,
        )
        .unwrap();
        std::fs::write(root.join("main.py"), "print('hello')\n").unwrap();
        let docker = ide_docker::docker_executable().expect("docker");
        let data = tempfile::tempdir().unwrap();
        let tail = Tail::default();
        let up = up(data.path().to_owned(), Command::new("devcontainer"), &docker, root, "", &tail)
            .await
            .unwrap_or_else(|e| panic!("{e:?}; the CLI said: {}", tail.text()));
        struct RemoveContainer<'a>(&'a Path, &'a str);
        impl Drop for RemoveContainer<'_> {
            fn drop(&mut self) {
                if let Err(e) = std::process::Command::new(self.0).args(["rm", "-f", self.1]).status() {
                    eprintln!("could not remove dev container {}: {e}", self.1);
                }
            }
        }
        let _container = RemoveContainer(&docker, &up.container);
        assert_eq!(up.folder, format!("/workspaces/{}", root.file_name().unwrap().to_string_lossy()));
        assert_eq!(up.user, "root");
        let found = probe(&docker, &up, "0.0.0-test").await.unwrap();
        assert_eq!(platform_os(&found.uname), "linux");
        assert!(found.installed.is_empty());
        let progress: Arc<Progress> = Arc::new(|_, _| {});
        let dir = version_dir(&found.home, "0.0.0-test");
        let bin = install(&docker, &up, &dir, "b1", &server, &progress).await.unwrap();
        assert_eq!(probe(&docker, &up, "0.0.0-test").await.unwrap().installed, std::slice::from_ref(&bin));
        let peer = spawn(&docker, &up, &bin, false, Arc::new(Silent), &tail).unwrap();
        let info: ide_host::rpc::ServerInfo = peer
            .request("initialize", serde_json::json!({ "version": ide_host::rpc::PROTOCOL_VERSION }), None)
            .await
            .unwrap_or_else(|e| panic!("{e:?}; the server said: {}", tail.text()));
        assert_eq!(info.os, "linux");
        let invoke =
            |cmd: &str, args: serde_json::Value| ide_host::rpc::Invoke { window: "main".into(), cmd: cmd.into(), args };
        let project: serde_json::Value = peer
            .request("invoke", invoke("open_project", serde_json::json!({ "path": up.folder })), None)
            .await
            .unwrap_or_else(|e| panic!("{e:?}; the server said: {}", tail.text()));
        assert_eq!(project["root"], up.folder);
        assert_eq!(project["trusted"], true, "the trust of the local folder is inherited");
        let files: serde_json::Value = peer
            .request("invoke", invoke("fs_read_dir", serde_json::json!({ "path": up.folder })), None)
            .await
            .unwrap_or_else(|e| panic!("{e:?}; the server said: {}", tail.text()));
        assert!(files.to_string().contains("main.py"), "the project is the local folder: {files}");
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(docker_sh(&docker, &up.container, "wc -l < /tmp/post-start"), "1", "postStartCommand ran once");
        // A port only the container's own network reaches (perl is in every Debian image).
        let listen = "perl -MIO::Socket::INET -e '$s = IO::Socket::INET->new(LocalAddr => \"127.0.0.1:8000\", \
            Listen => 5, ReuseAddr => 1) or die; while ($c = $s->accept) { print $c \"from the container\\n\"; close $c }'";
        let started = std::process::Command::new(&docker)
            .args(["exec", "-d", &up.container, "sh", "-c", listen])
            .status()
            .unwrap();
        assert!(started.success());
        let exec = Arc::new(Exec::new(
            docker.clone(),
            Up { container: up.container.clone(), user: up.user.clone(), folder: up.folder.clone() },
            bin.clone(),
        ));
        let tunnel = Tunnel::listen(exec, 0, "localhost", 8000).await.unwrap();
        let mut reply = String::new();
        for _ in 0..50 {
            use tokio::io::AsyncReadExt;
            let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", tunnel.port())).await.unwrap();
            reply.clear();
            let _ = socket.read_to_string(&mut reply).await;
            if !reply.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        assert_eq!(reply, "from the container\n");
        drop(tunnel);

        let term: Value = peer
            .request(
                "invoke",
                invoke(
                    "term_spawn",
                    json!({
                        "options": {
                            "cwd": up.folder, "shell": "/bin/sh", "args": ["-c", "exec sleep 300"],
                            "env": {}, "cols": 80, "rows": 24, "shellIntegration": false
                        },
                        "onOutput": { "$channel": 1 }
                    }),
                ),
                None,
            )
            .await
            .unwrap();
        let pid = term["pid"].as_u64().unwrap();
        peer.kill();
        peer.exited().await;
        let live = || docker_sh(&docker, &up.container, &format!("kill -0 {pid} 2>/dev/null && printf live"));
        assert_eq!(live(), "live", "the terminal must outlive the window in a dev container");

        let peer = spawn(&docker, &up, &bin, false, Arc::new(Silent), &Tail::default()).unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            let project: Value = peer.request("invoke", invoke("project_current", json!({})), None).await.unwrap();
            assert_eq!(project["root"], up.folder);
            let terms: Value = peer.request("invoke", invoke("term_list", json!({})), None).await.unwrap();
            assert_eq!(terms[0]["id"], term["id"]);
            peer.request::<_, ()>("shutdown", Value::Null, None).await.unwrap();
            peer.closed().await;
        })
        .await
        .expect("dev container backend did not reattach and stop");
        assert_eq!(docker_sh(&docker, &up.container, "printf running"), "running", "stopping the IDE keeps Docker up");
        for _ in 0..50 {
            if live().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("terminal process {pid} outlived backend shutdown");
    }

    fn platform_os(uname: &str) -> String {
        crate::remote_dev::platform(uname).0
    }
}
