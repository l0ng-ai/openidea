//! One-click "Deploy to Host" run configuration workflow:
//! optional local Maven/Gradle build -> SFTP artifact upload -> remote after-deploy command,
//! sequentially across one or more target SSH hosts.

use crate::service::RemoteService;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, SharedSink, TaskId};
use ide_run::{OutputChunk, RunConfig, RunInfo};
use ide_ssh::Output;
use ide_ssh::sftp::{SftpFs, join};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::AsyncReadExt;

pub const DEPLOY_TO_HOST_KIND: &str = "deploy-to-host";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeployMode {
    Upload,
    Maven,
    Gradle,
}

impl DeployMode {
    pub fn parse(raw: Option<&str>) -> IdeResult<Self> {
        match raw.map(str::trim).unwrap_or("upload") {
            "" | "upload" | "Upload File" => Ok(Self::Upload),
            "maven" | "Maven Build" => Ok(Self::Maven),
            "gradle" | "Gradle Build" => Ok(Self::Gradle),
            other => Err(IdeError::invalid(format!("Unknown deployment mode: {other}"))),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeployHostSpec {
    pub mode: DeployMode,
    pub file: String,
    pub build_project_dir: String,
    pub build_args: String,
    pub target_hosts: Vec<String>,
    pub target_dir: String,
    pub after_deploy: String,
}

#[derive(Clone, Debug)]
pub struct DeployBuildCommand {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}

pub fn parse_deploy_spec(config: &RunConfig) -> IdeResult<DeployHostSpec> {
    let params = &config.extras.params;
    let mode = DeployMode::parse(params.get("mode").map(String::as_str))?;
    let file = params.get("file").map(|s| s.trim().to_owned()).unwrap_or_default();
    let build_project_dir = params.get("buildProjectDir").map(|s| s.trim().to_owned()).unwrap_or_default();
    let build_args = params.get("buildArgs").map(|s| s.trim().to_owned()).unwrap_or_default();
    let target_dir = params.get("targetDir").map(|s| s.trim().to_owned()).unwrap_or_default();
    let after_deploy = params.get("afterDeploy").map(|s| s.trim().to_owned()).unwrap_or_default();
    let target_hosts = parse_host_list(params.get("targetHosts").map(String::as_str).unwrap_or(""))?;

    if mode == DeployMode::Upload && file.is_empty() {
        return Err(IdeError::invalid("Select a file to upload"));
    }
    if target_hosts.is_empty() {
        return Err(IdeError::invalid("Select at least one target host"));
    }
    if target_dir.is_empty() {
        return Err(IdeError::invalid("Target directory is required"));
    }

    Ok(DeployHostSpec { mode, file, build_project_dir, build_args, target_hosts, target_dir, after_deploy })
}

fn parse_host_list(raw: &str) -> IdeResult<Vec<String>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let items: Vec<String> = if trimmed.starts_with('[') {
        serde_json::from_str::<Vec<String>>(trimmed)
            .map_err(|e| IdeError::invalid(format!("Invalid targetHosts JSON: {e}")))?
    } else {
        trimmed.split(',').map(str::to_owned).collect()
    };
    let mut out = Vec::new();
    for id in items {
        let id = id.trim();
        if !id.is_empty() && !out.iter().any(|x| x == id) {
            out.push(id.to_owned());
        }
    }
    Ok(out)
}

/// Discovers the newest deployable `.war` or `.jar` artifact in `build_dir/target` (Maven)
/// or `build_dir/build/libs` (Gradle).
///
/// When `min_mtime` is provided (from a build that just ran), artifacts older than `min_mtime`
/// (with a 2-second filesystem timestamp slack) are ignored so a stale `.war` cannot outrank a
/// freshly built `.jar`.
pub fn discover_build_artifact(
    build_dir: &Path,
    mode: DeployMode,
    min_mtime: Option<std::time::SystemTime>,
) -> IdeResult<PathBuf> {
    let sub = match mode {
        DeployMode::Maven => build_dir.join("target"),
        DeployMode::Gradle => build_dir.join("build").join("libs"),
        DeployMode::Upload => return Err(IdeError::invalid("Upload mode requires an explicit file path")),
    };
    let entries = std::fs::read_dir(&sub).map_err(|_| {
        IdeError::not_found(format!(
            "No build output directory found at {}. Specify the artifact path manually.",
            sub.display()
        ))
    })?;

    let mut candidates: Vec<(u8, std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        let lower = name.to_ascii_lowercase();
        let is_war = lower.ends_with(".war");
        let is_jar = lower.ends_with(".jar");
        if !is_war && !is_jar {
            continue;
        }
        if lower.ends_with("-sources.jar")
            || lower.ends_with("-javadoc.jar")
            || lower.ends_with("-tests.jar")
            || lower.ends_with("-test-sources.jar")
            || lower.ends_with(".jar.original")
        {
            continue;
        }
        // Prefer WARs, then fat/executable JARs over Gradle's *-plain.jar.
        let priority = if is_war {
            3
        } else if !lower.ends_with("-plain.jar") {
            2
        } else {
            1
        };
        let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
        candidates.push((priority, modified, path));
    }

    let had_any = !candidates.is_empty();
    if let Some(started) = min_mtime {
        let cutoff = started.checked_sub(std::time::Duration::from_secs(2)).unwrap_or(std::time::UNIX_EPOCH);
        candidates.retain(|(_, modified, _)| *modified >= cutoff);
    }

    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)).then_with(|| a.2.cmp(&b.2)));
    candidates.into_iter().next().map(|(_, _, p)| p).ok_or_else(|| {
        if had_any && min_mtime.is_some() {
            IdeError::not_found(format!(
                "No newly built .war or .jar artifact found in {}. Specify the artifact path manually.",
                sub.display()
            ))
        } else {
            IdeError::not_found(format!(
                "No deployable .war or .jar artifact found in {}. Specify the artifact path manually.",
                sub.display()
            ))
        }
    })
}

fn resolve_artifact_path(
    root: &Path,
    spec: &DeployHostSpec,
    build_started: Option<std::time::SystemTime>,
) -> IdeResult<PathBuf> {
    let path = if !spec.file.is_empty() {
        let p = Path::new(&spec.file);
        if p.is_absolute() { p.to_path_buf() } else { root.join(p) }
    } else {
        let build_dir = if spec.build_project_dir.is_empty() {
            root.to_path_buf()
        } else {
            let p = Path::new(&spec.build_project_dir);
            if p.is_absolute() { p.to_path_buf() } else { root.join(p) }
        };
        discover_build_artifact(&build_dir, spec.mode, build_started)?
    };
    if !path.is_file() {
        return Err(IdeError::not_found(format!("Deployment file does not exist: {}", path.display())));
    }
    Ok(path)
}

fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.1} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

async fn run_local_build(
    cmd: &DeployBuildCommand,
    cancel: &CancellationToken,
    out: &(dyn Fn(OutputChunk) + Send + Sync),
) -> IdeResult<i32> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let display =
        if cmd.args.is_empty() { cmd.program.clone() } else { format!("{} {}", cmd.program, cmd.args.join(" ")) };
    out(OutputChunk::System { text: format!("[Deploy] Building project: {display}\n") });

    let mut command = tokio::process::Command::new(&cmd.program);
    command.args(&cmd.args);
    command.current_dir(&cmd.cwd);
    command.env_clear();
    command.envs(&cmd.env);
    command.stdin(Stdio::null());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    ide_core::process::prepare(command.as_std_mut());
    ide_core::process::own_group(command.as_std_mut());

    let mut child = command
        .spawn()
        .map_err(|e| IdeError::internal(format!("Failed to start build tool '{}': {e}", cmd.program)))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (tx, mut rx) = tokio::sync::mpsc::channel::<OutputChunk>(256);
    let pump = |reader: Option<tokio::process::ChildStdout>,
                err_reader: Option<tokio::process::ChildStderr>,
                tx: tokio::sync::mpsc::Sender<OutputChunk>| {
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            if let Some(mut r) = reader {
                while let Ok(n) = r.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if tx
                        .send(OutputChunk::Stdout { text: String::from_utf8_lossy(&buf[..n]).into_owned() })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
            if let Some(mut r) = err_reader {
                while let Ok(n) = r.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if tx
                        .send(OutputChunk::Stderr { text: String::from_utf8_lossy(&buf[..n]).into_owned() })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        })
    };
    let h1 = pump(stdout, None, tx.clone());
    let h2 = pump(None, stderr, tx.clone());
    drop(tx);

    let drain_task = async {
        while let Some(chunk) = rx.recv().await {
            out(chunk);
        }
    };

    let status = tokio::select! {
        res = async {
            let status = child.wait().await?;
            let _ = tokio::join!(h1, h2);
            drain_task.await;
            Ok::<_, std::io::Error>(status)
        } => res.map_err(|e| IdeError::internal(format!("Build process error: {e}")))?,
        _ = cancel.cancelled() => {
            if let Some(pid) = child.id() {
                ide_core::process::kill_tree_of(pid);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(IdeError::cancelled());
        }
    };

    Ok(status.code().unwrap_or(1))
}

/// Inputs needed to run a "Deploy to Host" execution in the background.
#[derive(Debug, Clone)]
pub struct DeployToHostRequest {
    pub spec: DeployHostSpec,
    pub build_cmd: Option<DeployBuildCommand>,
    pub preserve_timestamps: bool,
}

impl RemoteService {
    /// Starts a "Deploy to Host" workflow in the background and streams its logs to `on_output`.
    pub fn run_deploy_to_host(
        &self,
        root: &Path,
        config: &RunConfig,
        request: DeployToHostRequest,
        sink: SharedSink,
        on_output: Box<dyn Fn(OutputChunk) + Send + Sync>,
    ) -> RunInfo {
        let DeployToHostRequest { spec, build_cmd, preserve_timestamps } = request;
        let ssh = self.ssh.clone();
        let root = root.to_path_buf();
        let task_sink = sink.clone();
        self.runs.start_managed(config, sink, on_output, move |handle, out| async move {
            let build_started = build_cmd.as_ref().map(|_| std::time::SystemTime::now());
            if let Some(cmd) = build_cmd {
                let code = run_local_build(&cmd, handle.cancel_token(), &*out).await?;
                if code != 0 {
                    out(OutputChunk::Stderr { text: format!("\n[Deploy] Build failed with exit code {code}\n") });
                    return Ok(code);
                }
            }

            if handle.cancel_token().is_cancelled() {
                return Err(IdeError::cancelled());
            }

            let local_file = resolve_artifact_path(&root, &spec, build_started)?;
            let file_name = local_file
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| IdeError::invalid("Invalid deployment file name"))?
                .to_owned();
            let file_size = std::fs::metadata(&local_file)?.len();
            let total_hosts = spec.target_hosts.len();
            let mut updated_hosts: Vec<String> = Vec::new();

            let outcome: IdeResult<i32> = async {
                for (idx, ssh_id) in spec.target_hosts.iter().enumerate() {
                    if handle.cancel_token().is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    let cfg = ssh.config(ssh_id)?;
                    let label = if cfg.name.trim().is_empty() {
                        cfg.label()
                    } else {
                        format!("{} ({})", cfg.name.trim(), cfg.label())
                    };
                    out(OutputChunk::System {
                        text: format!("[Deploy] [{}/{}] Connecting to {label}...\n", idx + 1, total_hosts),
                    });

                    let session = tokio::select! {
                        res = ssh.session(ssh_id) => res?,
                        _ = handle.cancel_token().cancelled() => return Err(IdeError::cancelled()),
                    };

                    let sftp = SftpFs::new(session.sftp().await?);
                    let remote_dir = sftp.resolve(&spec.target_dir).await?;
                    sftp.mkdir_all(&remote_dir).await?;
                    let remote_file = join(&remote_dir, &file_name);

                    out(OutputChunk::System {
                        text: format!(
                            "[Deploy] Uploading {file_name} ({}) -> {remote_file}\n",
                            format_bytes(file_size)
                        ),
                    });

                    let task_id = TaskId::next();
                    let cancel_for_task = handle.cancel_token().clone();
                    let cancel_handle = ide_core::task::on_cancel(task_id, move || cancel_for_task.cancel());
                    let task_title = format!("Deploying {file_name} to {label}");
                    let mut last_bucket = 0u8;
                    let mut last_task_pct: Option<u8> = None;
                    let mut last_task_emit: Option<std::time::Instant> = None;
                    let upload_res = sftp
                        .upload_stream(
                            &local_file,
                            &remote_file,
                            preserve_timestamps,
                            handle.cancel_token(),
                            |sent, total| {
                                let fraction =
                                    if total == 0 { 1.0 } else { (sent as f64 / total as f64).clamp(0.0, 1.0) };
                                let pct = (fraction * 100.0).round() as u8;
                                let bucket = pct / 20;
                                if bucket > last_bucket && bucket <= 5 {
                                    last_bucket = bucket;
                                    out(OutputChunk::System {
                                        text: format!(
                                            "[Deploy] Upload progress: {}% ({}/{})\n",
                                            bucket * 20,
                                            format_bytes(sent),
                                            format_bytes(total)
                                        ),
                                    });
                                }
                                let should_emit = sent == total
                                    || last_task_pct.is_none_or(|prev| pct > prev)
                                    || last_task_emit
                                        .is_none_or(|t| t.elapsed() >= std::time::Duration::from_millis(100));
                                if should_emit {
                                    last_task_pct = Some(pct);
                                    last_task_emit = Some(std::time::Instant::now());
                                    task_sink.emit(IdeEvent::Task {
                                        id: task_id,
                                        title: task_title.clone(),
                                        message: Some(remote_file.clone()),
                                        fraction: Some(fraction as f32),
                                        done: false,
                                        cancellable: true,
                                    });
                                }
                            },
                        )
                        .await;
                    drop(cancel_handle);
                    task_sink.emit(IdeEvent::Task {
                        id: task_id,
                        title: task_title,
                        message: None,
                        fraction: Some(1.0),
                        done: true,
                        cancellable: false,
                    });
                    sftp.close().await;
                    upload_res?;

                    if !spec.after_deploy.is_empty() {
                        if handle.cancel_token().is_cancelled() {
                            return Err(IdeError::cancelled());
                        }
                        out(OutputChunk::System {
                            text: format!("[Deploy] Running after-deploy command on {label}: {}\n", spec.after_deploy),
                        });
                        let cmd_out = out.clone();
                        let process = session
                            .spawn(
                                &spec.after_deploy,
                                None,
                                Box::new(move |chunk| match chunk {
                                    Output::Stdout(b) => {
                                        cmd_out(OutputChunk::Stdout { text: String::from_utf8_lossy(b).into_owned() })
                                    }
                                    Output::Stderr(b) => {
                                        cmd_out(OutputChunk::Stderr { text: String::from_utf8_lossy(b).into_owned() })
                                    }
                                }),
                            )
                            .await?;
                        let process = Arc::new(process);
                        handle.set_process(Some(process.clone()));
                        let exit = tokio::select! {
                            code = process.wait() => code,
                            _ = handle.abandon_token().cancelled() => None,
                        };
                        handle.set_process(None);

                        if handle.cancel_token().is_cancelled() || handle.is_stopping() {
                            return Err(IdeError::cancelled());
                        }
                        match exit {
                            Some(0) => {}
                            Some(c) => {
                                out(OutputChunk::Stderr {
                                    text: format!("[Deploy] After-deploy command failed on {label} (exit code {c})\n"),
                                });
                                return Ok(c as i32);
                            }
                            None => {
                                out(OutputChunk::Stderr {
                                    text: format!(
                                        "[Deploy] After-deploy command terminated without exit status on {label}\n"
                                    ),
                                });
                                return Ok(1);
                            }
                        }
                    }
                    updated_hosts.push(label.clone());
                    out(OutputChunk::System { text: format!("[Deploy] Finished {label}.\n") });
                }
                Ok(0)
            }
            .await;

            if !updated_hosts.is_empty() && !matches!(outcome, Ok(0)) {
                out(OutputChunk::System {
                    text: format!(
                        "[Deploy] Stopped before completing all hosts; already updated: {}\n",
                        updated_hosts.join(", ")
                    ),
                });
            }

            let code = outcome?;
            if code != 0 {
                return Ok(code);
            }

            out(OutputChunk::System {
                text: format!("[Deploy] Deployment completed successfully ({total_hosts} host(s)).\n"),
            });
            Ok(0)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::remote_settings::{SshAuth, SshConfiguration};
    use ide_ssh::{SshFiles, SshManager};
    use std::sync::Mutex as StdMutex;

    fn base_config(params: BTreeMap<String, String>) -> RunConfig {
        let extras = ide_run::RunExtras { params, ..Default::default() };
        RunConfig {
            id: "deploy-1".into(),
            name: "Deploy App".into(),
            kind: DEPLOY_TO_HOST_KIND.into(),
            command: String::new(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras,
        }
    }

    #[test]
    fn parses_and_validates_deploy_spec() {
        let missing_hosts = base_config(BTreeMap::from([
            ("mode".into(), "upload".into()),
            ("file".into(), "target/app.war".into()),
            ("targetDir".into(), "/opt/app".into()),
        ]));
        assert!(parse_deploy_spec(&missing_hosts).is_err());

        let valid = base_config(BTreeMap::from([
            ("mode".into(), "maven".into()),
            ("targetHosts".into(), r#"["h1","h2","h1"]"#.into()),
            ("targetDir".into(), "/opt/app".into()),
            ("afterDeploy".into(), "sh /opt/restart.sh".into()),
        ]));
        let spec = parse_deploy_spec(&valid).unwrap();
        assert_eq!(spec.mode, DeployMode::Maven);
        assert_eq!(spec.target_hosts, vec!["h1", "h2"]);
        assert_eq!(spec.target_dir, "/opt/app");

        let malformed = base_config(BTreeMap::from([
            ("mode".into(), "upload".into()),
            ("file".into(), "target/app.war".into()),
            ("targetHosts".into(), "[broken".into()),
            ("targetDir".into(), "/opt/app".into()),
        ]));
        let err = parse_deploy_spec(&malformed).unwrap_err();
        assert!(err.message.contains("targetHosts"), "unexpected error: {}", err.message);
    }

    #[test]
    fn discovers_maven_and_gradle_artifacts() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("demo-sources.jar"), b"src").unwrap();
        std::fs::write(target.join("demo.jar"), b"jar").unwrap();
        std::fs::write(target.join("demo.war"), b"war").unwrap();
        let found = discover_build_artifact(tmp.path(), DeployMode::Maven, None).unwrap();
        assert_eq!(found.file_name().unwrap(), "demo.war");

        let libs = tmp.path().join("build/libs");
        std::fs::create_dir_all(&libs).unwrap();
        std::fs::write(libs.join("svc-plain.jar"), b"plain").unwrap();
        std::fs::write(libs.join("svc-1.0.jar"), b"fat").unwrap();
        let found = discover_build_artifact(tmp.path(), DeployMode::Gradle, None).unwrap();
        assert_eq!(found.file_name().unwrap(), "svc-1.0.jar");
    }

    #[test]
    fn discovers_fresh_artifact_over_stale_war_and_errors_when_all_stale() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("target");
        std::fs::create_dir_all(&target).unwrap();

        let now = std::time::SystemTime::now();
        let old_time = now.checked_sub(std::time::Duration::from_secs(60)).unwrap();
        let war = std::fs::File::create(target.join("old.war")).unwrap();
        war.set_modified(old_time).unwrap();
        std::fs::write(target.join("fresh.jar"), b"jar").unwrap();

        let found = discover_build_artifact(tmp.path(), DeployMode::Maven, Some(now)).unwrap();
        assert_eq!(found.file_name().unwrap(), "fresh.jar");

        let future = now + std::time::Duration::from_secs(60);
        let err = discover_build_artifact(tmp.path(), DeployMode::Maven, Some(future)).unwrap_err();
        assert!(err.message.contains("No newly built"), "unexpected error: {}", err.message);
    }

    async fn setup_ssh(root: &Path, id: &str, exec: ide_ssh::testing::ExecFn, ssh: &SshManager) {
        let port = ide_ssh::testing::sshd(root.to_path_buf(), exec).await;
        let mut configs = ssh.configs();
        configs.push(SshConfiguration {
            id: id.into(),
            name: id.into(),
            host: "127.0.0.1".into(),
            port: Some(port),
            user: "dev".into(),
            auth: SshAuth::Password,
            ..Default::default()
        });
        ssh.set_configs(configs);
        ssh.set_secret(id, Some("secret".into()), false).unwrap();
        assert!(ssh.session(id).await.is_err());
        ssh.trust_host(id).await.unwrap();
    }

    #[tokio::test]
    async fn deploys_to_multiple_hosts_and_stops_on_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join("target")).unwrap();
        let artifact = project.join("target/demo.war");
        std::fs::write(&artifact, b"hello-war-payload").unwrap();

        let host1_root = tmp.path().join("host1");
        let host2_root = tmp.path().join("host2");
        std::fs::create_dir_all(&host1_root).unwrap();
        std::fs::create_dir_all(&host2_root).unwrap();

        let ssh = Arc::new(SshManager::with_files(
            tmp.path().join("secrets.json"),
            SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None },
        ));
        let fail_host1 = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fail_flag = fail_host1.clone();
        setup_ssh(
            &host1_root,
            "h1",
            Arc::new(move |cmd| {
                if fail_flag.load(std::sync::atomic::Ordering::Acquire) {
                    (format!("fail: {cmd}\n"), 2)
                } else {
                    (format!("ok1: {cmd}\n"), 0)
                }
            }),
            &ssh,
        )
        .await;
        setup_ssh(&host2_root, "h2", Arc::new(|cmd| (format!("ok2: {cmd}\n"), 0)), &ssh).await;

        let service = RemoteService::new(ssh, tmp.path().join("cache"));
        let config = base_config(BTreeMap::from([
            ("mode".into(), "upload".into()),
            ("file".into(), "target/demo.war".into()),
            ("targetHosts".into(), r#"["h1","h2"]"#.into()),
            ("targetDir".into(), "/srv/app".into()),
            ("afterDeploy".into(), "sh /srv/restart.sh".into()),
        ]));
        let spec = parse_deploy_spec(&config).unwrap();

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink: SharedSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let info = service.run_deploy_to_host(
            &project,
            &config,
            DeployToHostRequest { spec: spec.clone(), build_cmd: None, preserve_timestamps: true },
            sink,
            Box::new(|_| {}),
        );
        let code = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match rx.recv().await.unwrap() {
                    IdeEvent::RunExited { run, code } if run == info.id => break code,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(code, Some(0));
        assert_eq!(std::fs::read(host1_root.join("srv/app/demo.war")).unwrap(), b"hello-war-payload");
        assert_eq!(std::fs::read(host2_root.join("srv/app/demo.war")).unwrap(), b"hello-war-payload");

        // Now fail on host 1: host 2 must not be touched.
        std::fs::remove_file(host2_root.join("srv/app/demo.war")).unwrap();
        fail_host1.store(true, std::sync::atomic::Ordering::Release);
        let (tx2, mut rx2) = tokio::sync::mpsc::unbounded_channel();
        let sink2: SharedSink = Arc::new(move |ev| {
            let _ = tx2.send(ev);
        });
        let info2 = service.run_deploy_to_host(
            &project,
            &config,
            DeployToHostRequest { spec, build_cmd: None, preserve_timestamps: true },
            sink2,
            Box::new(|_| {}),
        );
        let code2 = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match rx2.recv().await.unwrap() {
                    IdeEvent::RunExited { run, code } if run == info2.id => break code,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(code2, Some(2));
        assert!(!host2_root.join("srv/app/demo.war").exists());
    }

    #[tokio::test]
    async fn cancels_deploy_to_host_via_stop() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("app.jar"), b"jar").unwrap();
        let host_root = tmp.path().join("host");
        std::fs::create_dir_all(&host_root).unwrap();

        let ssh = Arc::new(SshManager::with_files(
            tmp.path().join("secrets.json"),
            SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None },
        ));
        let port = ide_ssh::testing::sshd_with_process(host_root.clone(), |_| {
            let mut cmd = tokio::process::Command::new("sh");
            cmd.args(["-c", "sleep 30"]);
            Some(cmd)
        })
        .await;
        ssh.set_configs(vec![SshConfiguration {
            id: "h1".into(),
            name: "h1".into(),
            host: "127.0.0.1".into(),
            port: Some(port),
            user: "dev".into(),
            auth: SshAuth::Password,
            ..Default::default()
        }]);
        ssh.set_secret("h1", Some("secret".into()), false).unwrap();
        assert!(ssh.session("h1").await.is_err());
        ssh.trust_host("h1").await.unwrap();

        let service = RemoteService::new(ssh, tmp.path().join("cache"));
        let config = base_config(BTreeMap::from([
            ("mode".into(), "upload".into()),
            ("file".into(), "app.jar".into()),
            ("targetHosts".into(), r#"["h1"]"#.into()),
            ("targetDir".into(), "/srv/app".into()),
            ("afterDeploy".into(), "sleep 30".into()),
        ]));
        let spec = parse_deploy_spec(&config).unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink: SharedSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let output = Arc::new(StdMutex::new(Vec::<String>::new()));
        let out_copy = output.clone();
        let info = service.run_deploy_to_host(
            &project,
            &config,
            DeployToHostRequest { spec, build_cmd: None, preserve_timestamps: true },
            sink,
            Box::new(move |chunk| {
                let text = match chunk {
                    OutputChunk::System { text } | OutputChunk::Stdout { text } | OutputChunk::Stderr { text } => text,
                };
                out_copy.lock().unwrap().push(text);
            }),
        );

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !output.lock().unwrap().iter().any(|l| l.contains("Running after-deploy command")) {
            assert!(std::time::Instant::now() < deadline, "timed out waiting for after-deploy start");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        service.runs.stop(info.id, std::time::Duration::from_millis(50)).unwrap();
        let code = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match rx.recv().await.unwrap() {
                    IdeEvent::RunExited { run, code } if run == info.id => break code,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(code, None);
    }

    #[tokio::test]
    async fn cancel_during_upload_preserves_existing_remote_artifact_and_cleans_part_file() {
        let tmp = tempfile::tempdir().unwrap();
        let local_file = tmp.path().join("demo.war");
        std::fs::write(&local_file, vec![b'n'; 256 * 1024]).unwrap();

        let host_root = tmp.path().join("host");
        std::fs::create_dir_all(host_root.join("srv/app")).unwrap();
        std::fs::write(host_root.join("srv/app/demo.war"), b"old-working-war").unwrap();

        let ssh = Arc::new(SshManager::with_files(
            tmp.path().join("secrets.json"),
            SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None },
        ));
        setup_ssh(&host_root, "h1", Arc::new(|_| (String::new(), 0)), &ssh).await;

        let session = ssh.session("h1").await.unwrap();
        let sftp = SftpFs::new(session.sftp().await.unwrap());
        let cancel = CancellationToken::new();
        let err = sftp
            .upload_stream(&local_file, "/srv/app/demo.war", false, &cancel, |_, _| cancel.cancel())
            .await
            .unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled, "expected cancelled error, got: {err:?}");
        sftp.close().await;

        assert_eq!(std::fs::read(host_root.join("srv/app/demo.war")).unwrap(), b"old-working-war");
        let entries: Vec<_> = std::fs::read_dir(host_root.join("srv/app"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["demo.war"]);
    }

    #[tokio::test]
    async fn build_failure_stops_without_uploading_and_build_cancel_exits() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join("target")).unwrap();
        std::fs::write(project.join("target/demo.war"), b"stale").unwrap();

        let host_root = tmp.path().join("host");
        std::fs::create_dir_all(&host_root).unwrap();
        let ssh = Arc::new(SshManager::with_files(
            tmp.path().join("secrets.json"),
            SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None },
        ));
        setup_ssh(&host_root, "h1", Arc::new(|_| (String::new(), 0)), &ssh).await;
        let service = RemoteService::new(ssh, tmp.path().join("cache"));

        let config = base_config(BTreeMap::from([
            ("mode".into(), "maven".into()),
            ("targetHosts".into(), r#"["h1"]"#.into()),
            ("targetDir".into(), "/srv/app".into()),
        ]));
        let spec = parse_deploy_spec(&config).unwrap();

        #[cfg(unix)]
        let fail_cmd = DeployBuildCommand {
            program: "sh".into(),
            args: vec!["-c".into(), "exit 3".into()],
            cwd: project.clone(),
            env: BTreeMap::new(),
        };
        #[cfg(windows)]
        let fail_cmd = DeployBuildCommand {
            program: "cmd".into(),
            args: vec!["/C".into(), "exit 3".into()],
            cwd: project.clone(),
            env: BTreeMap::new(),
        };

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink: SharedSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let info = service.run_deploy_to_host(
            &project,
            &config,
            DeployToHostRequest { spec: spec.clone(), build_cmd: Some(fail_cmd), preserve_timestamps: true },
            sink,
            Box::new(|_| {}),
        );
        let code = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match rx.recv().await.unwrap() {
                    IdeEvent::RunExited { run, code } if run == info.id => break code,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(code, Some(3));
        assert!(!host_root.join("srv/app/demo.war").exists());

        #[cfg(unix)]
        let sleep_cmd = DeployBuildCommand {
            program: "sh".into(),
            args: vec!["-c".into(), "sleep 30".into()],
            cwd: project.clone(),
            env: BTreeMap::new(),
        };
        #[cfg(windows)]
        let sleep_cmd = DeployBuildCommand {
            program: "powershell".into(),
            args: vec!["-NoProfile".into(), "-Command".into(), "Start-Sleep -Seconds 30".into()],
            cwd: project.clone(),
            env: BTreeMap::new(),
        };

        let (tx2, mut rx2) = tokio::sync::mpsc::unbounded_channel();
        let sink2: SharedSink = Arc::new(move |ev| {
            let _ = tx2.send(ev);
        });
        let output = Arc::new(StdMutex::new(Vec::<String>::new()));
        let out_copy = output.clone();
        let info2 = service.run_deploy_to_host(
            &project,
            &config,
            DeployToHostRequest { spec, build_cmd: Some(sleep_cmd), preserve_timestamps: true },
            sink2,
            Box::new(move |chunk| {
                let text = match chunk {
                    OutputChunk::System { text } | OutputChunk::Stdout { text } | OutputChunk::Stderr { text } => text,
                };
                out_copy.lock().unwrap().push(text);
            }),
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !output.lock().unwrap().iter().any(|l| l.contains("Building project")) {
            assert!(std::time::Instant::now() < deadline, "timed out waiting for build start");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        service.runs.stop(info2.id, std::time::Duration::from_millis(50)).unwrap();
        let code2 = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match rx2.recv().await.unwrap() {
                    IdeEvent::RunExited { run, code } if run == info2.id => break code,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(code2, None);
    }
}
