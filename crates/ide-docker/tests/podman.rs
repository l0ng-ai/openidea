//! Podman CLI output alongside the Docker formats used by Services.
use ide_docker::{parse_containers, parse_event, parse_volumes};

#[test]
fn podman_keeps_the_labels_and_mounts_of_dev_containers() {
    let listed = parse_containers(
        r#"{"ID":"abc","Names":"app","State":"running","Labels":{"devcontainer.local_folder":"/work/a,b=c"},"Mounts":["/app","/data"]}
{"ID":"def","Names":"db","State":"exited","Labels":null,"Mounts":[]}"#,
    );
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].labels["devcontainer.local_folder"], "/work/a,b=c");
    assert_eq!(listed[0].mounts, ["/app", "/data"]);
    assert!(listed[1].labels.is_empty());
    let volumes = parse_volumes(r#"{"Name":"data","Labels":{"project":"app"},"Scope":"local"}"#);
    assert_eq!(volumes[0].labels["project"], "app");
}

#[test]
fn podman_events_refresh_services() {
    let event = parse_event(r#"{"ID":"abc","Name":"app","Status":"start","Type":"container"}"#).unwrap();
    assert_eq!(event.action, "start");
    assert!(parse_event(r#"{"Type":"container","Status":"exec"}"#).is_none());
}

#[test]
#[ignore = "requires rootless Podman alone, without a Docker socket or overrides"]
fn services_uses_podman_only_for_the_default_connection() {
    use ide_docker::{DockerAvailability, DockerEndpoint, run_env, snapshot};

    let snap = snapshot(&DockerEndpoint::Default);
    assert!(matches!(snap.availability, DockerAvailability::Ready { .. }), "{:?}", snap.availability);
    assert!(snap.errors.is_empty(), "{:?}", snap.errors);
    assert!(run_env(&DockerEndpoint::Default).unwrap().contains_key("OPENIDEA_DOCKER"));
    let saved = DockerEndpoint::Socket { path: "/missing/podman.sock".into() };
    assert_eq!(run_env(&saved).unwrap(), saved.env_vars());
}
