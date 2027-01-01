//! Real Docker / Compose checks for environment edits and safe container recreation.
//!
//! Run with:
//! `cargo test -p ide-docker --test recreate_real -- --ignored --test-threads=1`

use ide_core::CancellationToken;
use ide_docker::{DockerEndpoint, DockerEnvVar, recreate_container};
use serde_json::Value;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

fn docker(args: &[&str]) -> Output {
    Command::new("docker").args(args).output().expect("docker CLI must be available")
}

fn docker_ok(args: &[&str]) -> String {
    let out = docker(args);
    assert!(
        out.status.success(),
        "docker {} failed:\n{}\n{}",
        args.join(" "),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn inspect(id: &str) -> Value {
    let mut value: Value =
        serde_json::from_str(&docker_ok(&["inspect", "--type", "container", id])).expect("inspect JSON");
    value.as_array_mut().and_then(|items| items.pop()).expect("one inspected container")
}

fn one<T>(value: &[T]) -> &T {
    assert_eq!(value.len(), 1, "expected one value");
    &value[0]
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn suffix() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    format!("{:x}{:x}", std::process::id(), now)
}

struct Cleanup {
    containers: Vec<String>,
    network: Option<String>,
    volume: Option<String>,
    compose: Option<(String, PathBuf)>,
    _dir: Option<tempfile::TempDir>,
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        if let Some((project, file)) = &self.compose {
            let _ = docker(&[
                "compose",
                "-p",
                project,
                "-f",
                file.to_string_lossy().as_ref(),
                "down",
                "--volumes",
                "--remove-orphans",
            ]);
        }
        for container in &self.containers {
            let _ = docker(&["rm", "--force", container]);
        }
        if let Some(network) = &self.network {
            let _ = docker(&["network", "rm", network]);
        }
        if let Some(volume) = &self.volume {
            let _ = docker(&["volume", "rm", volume]);
        }
    }
}

fn env_map(inspect: &Value) -> std::collections::BTreeMap<String, String> {
    inspect["Config"]["Env"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|entry| match entry.split_once('=') {
            Some((key, value)) => (key.to_owned(), value.to_owned()),
            None => (entry.to_owned(), String::new()),
        })
        .collect()
}

fn edited_env(inspect: &Value, changes: &[(&str, &str)]) -> Vec<DockerEnvVar> {
    let mut env = env_map(inspect);
    for (key, value) in changes {
        env.insert((*key).to_owned(), (*value).to_owned());
    }
    env.into_iter().map(|(key, value)| DockerEnvVar { key, value }).collect()
}

#[test]
#[ignore = "requires a running Docker daemon"]
fn recreates_a_container_with_new_env_and_preserves_runtime_config() {
    let tag = suffix();
    let name = format!("oi-env-{tag}");
    let network = format!("oi-env-net-{tag}");
    let volume = format!("oi-env-vol-{tag}");
    let port = free_port();
    let cleanup = Cleanup {
        containers: vec![name.clone()],
        network: Some(network.clone()),
        volume: Some(volume.clone()),
        compose: None,
        _dir: None,
    };
    docker_ok(&["network", "create", &network]);
    docker_ok(&["volume", "create", &volume]);
    let port_mapping = format!("127.0.0.1:{port}:8080");
    let mount = format!("{volume}:/data:ro");
    docker_ok(&[
        "create",
        "--name",
        &name,
        "--network",
        &network,
        "--network-alias",
        "api",
        "--restart",
        "on-failure:3",
        "--memory",
        "64m",
        "--cpus",
        "0.5",
        "--workdir",
        "/app",
        "--user",
        "1000:1000",
        "--label",
        "openidea.e2e=true",
        "--publish",
        &port_mapping,
        "--volume",
        &mount,
        "--env",
        "MODE=old",
        "--env",
        "API_TOKEN=old-secret",
        "alpine:3.20",
        "sleep",
        "3600",
    ]);
    docker_ok(&["start", &name]);
    let old = inspect(&name);
    let old_id = old["Id"].as_str().unwrap().to_owned();
    let environment = edited_env(&old, &[("MODE", "new"), ("API_TOKEN", "next-secret")]);
    let new_id =
        recreate_container(&DockerEndpoint::default(), &old_id, &environment, &CancellationToken::new(), &|_| {})
            .unwrap();
    assert_ne!(new_id, old_id);
    let new = inspect(&new_id);
    assert_eq!(new["Name"], format!("/{name}"));
    assert_eq!(new["State"]["Running"], true);
    assert_eq!(env_map(&new).get("MODE").map(String::as_str), Some("new"));
    assert_eq!(env_map(&new).get("API_TOKEN").map(String::as_str), Some("next-secret"));
    assert_eq!(new["Config"]["Image"], "alpine:3.20");
    assert_eq!(new["Config"]["Cmd"], serde_json::json!(["sleep", "3600"]));
    assert_eq!(new["Config"]["WorkingDir"], "/app");
    assert_eq!(new["Config"]["User"], "1000:1000");
    assert_eq!(new["Config"]["Labels"]["openidea.e2e"], "true");
    assert_eq!(new["HostConfig"]["RestartPolicy"]["Name"], "on-failure");
    assert_eq!(new["HostConfig"]["RestartPolicy"]["MaximumRetryCount"], 3);
    assert_eq!(new["HostConfig"]["Memory"], 67_108_864);
    assert_eq!(new["HostConfig"]["NanoCpus"], 500_000_000);
    assert_eq!(new["HostConfig"]["PortBindings"]["8080/tcp"][0]["HostPort"], port.to_string());
    assert_eq!(new["Mounts"][0]["Name"], volume);
    assert_eq!(new["Mounts"][0]["Destination"], "/data");
    assert_eq!(new["Mounts"][0]["RW"], false);
    assert!(
        new["NetworkSettings"]["Networks"].as_object().is_some_and(|networks| networks.contains_key(&network)),
        "networks: {}",
        new["NetworkSettings"]["Networks"]
    );
    assert!(
        new["NetworkSettings"]["Networks"][&network]["Aliases"].as_array().unwrap().iter().any(|alias| alias == "api")
    );
    assert!(docker(&["inspect", &old_id]).status.code() != Some(0));
    drop(cleanup);
}

#[test]
#[ignore = "requires a running Docker daemon"]
fn failed_recreation_keeps_the_old_container_and_removes_temporary_ones() {
    let tag = suffix();
    let name = format!("oi-env-fail-{tag}");
    let port = free_port();
    let cleanup = Cleanup { containers: vec![name.clone()], network: None, volume: None, compose: None, _dir: None };
    let script = r#"if [ "$MODE" = bad ]; then exit 1; fi; sleep 3600"#;
    let port_mapping = format!("127.0.0.1:{port}:8080");
    docker_ok(&[
        "create",
        "--name",
        &name,
        "--publish",
        &port_mapping,
        "--env",
        "MODE=old",
        "--entrypoint",
        "/bin/sh",
        "alpine:3.20",
        "-c",
        script,
    ]);
    docker_ok(&["start", &name]);
    let old = inspect(&name);
    let old_id = old["Id"].as_str().unwrap().to_owned();
    let environment = edited_env(&old, &[("MODE", "bad")]);
    let error =
        recreate_container(&DockerEndpoint::default(), &old_id, &environment, &CancellationToken::new(), &|_| {})
            .unwrap_err();
    assert!(error.message.contains("previous container was restored"), "{}", error.message);
    let restored = inspect(&old_id);
    assert_eq!(restored["Name"], format!("/{name}"));
    assert_eq!(restored["State"]["Running"], true);
    assert_eq!(env_map(&restored).get("MODE").map(String::as_str), Some("old"));
    let temporary = docker_ok(&["ps", "--all", "--filter", &format!("name={name}-oi-"), "--format", "{{.ID}}"]);
    assert!(temporary.is_empty(), "temporary containers left behind: {temporary}");
    drop(cleanup);
}

#[test]
#[ignore = "requires a running Docker daemon with Docker Compose"]
fn recreates_only_the_target_compose_service_without_editing_its_files() {
    let tag = suffix();
    let project = format!("oi-env-compose-{tag}");
    let port = free_port();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("compose.yaml");
    let source = format!(
        r#"services:
  app:
    image: alpine:3.20
    command: ["sleep", "3600"]
    working_dir: /app
    user: "1000:1000"
    environment:
      MODE: old
      API_TOKEN: old-secret
    ports:
      - "127.0.0.1:{port}:8080"
    volumes:
      - cache:/data
    labels:
      openidea.e2e: "true"
    restart: "on-failure:3"
    mem_limit: 64m
    cpus: 0.5
  other:
    image: alpine:3.20
    command: ["sleep", "3600"]
volumes:
  cache:
"#
    );
    std::fs::write(&file, &source).unwrap();
    let cleanup = Cleanup {
        containers: Vec::new(),
        network: None,
        volume: None,
        compose: Some((project.clone(), file.clone())),
        _dir: Some(dir),
    };
    docker_ok(&["compose", "-p", &project, "-f", file.to_string_lossy().as_ref(), "up", "--detach", "--no-build"]);
    let service_ids = |service: &str| -> Vec<String> {
        docker_ok(&[
            "ps",
            "--all",
            "--quiet",
            "--filter",
            &format!("label=com.docker.compose.project={project}"),
            "--filter",
            &format!("label=com.docker.compose.service={service}"),
        ])
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
    };
    let old_app_id = one(&service_ids("app")).clone();
    let other_id = one(&service_ids("other")).clone();
    let old = inspect(&old_app_id);
    let before = std::fs::read_to_string(&file).unwrap();
    let temp_before = temp_overrides();
    let environment = edited_env(&old, &[("MODE", "new"), ("API_TOKEN", "next-secret")]);
    let new_id =
        recreate_container(&DockerEndpoint::default(), &old_app_id, &environment, &CancellationToken::new(), &|_| {})
            .unwrap();
    assert_ne!(new_id, old_app_id);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
    assert_eq!(temp_overrides(), temp_before);
    assert_eq!(one(&service_ids("other")), &other_id);
    assert!(new_id.starts_with(one(&service_ids("app"))));
    let new = inspect(&new_id);
    assert_eq!(new["State"]["Running"], true);
    assert_eq!(env_map(&new).get("MODE").map(String::as_str), Some("new"));
    assert_eq!(env_map(&new).get("API_TOKEN").map(String::as_str), Some("next-secret"));
    assert_eq!(new["Config"]["Image"], "alpine:3.20");
    assert_eq!(new["Config"]["Cmd"], serde_json::json!(["sleep", "3600"]));
    assert_eq!(new["Config"]["WorkingDir"], "/app");
    assert_eq!(new["Config"]["User"], "1000:1000");
    assert_eq!(new["Config"]["Labels"]["openidea.e2e"], "true");
    assert_eq!(new["HostConfig"]["RestartPolicy"]["Name"], "on-failure");
    assert_eq!(new["HostConfig"]["RestartPolicy"]["MaximumRetryCount"], 3);
    assert_eq!(new["HostConfig"]["Memory"], 67_108_864);
    assert_eq!(new["HostConfig"]["NanoCpus"], 500_000_000);
    assert_eq!(new["HostConfig"]["PortBindings"]["8080/tcp"][0]["HostPort"], port.to_string());
    assert!(
        new["Mounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mount| mount["Destination"] == "/data" && mount["Type"] == "volume")
    );
    assert_eq!(old["HostConfig"]["PortBindings"], new["HostConfig"]["PortBindings"]);
    drop(cleanup);
}

fn temp_overrides() -> usize {
    std::fs::read_dir(std::env::temp_dir())
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("openidea-compose-"))
        .count()
}
