//! Listing containers with a Docker older than 20.10, whose templates have no `State`.
#![cfg(unix)]

use ide_docker::{DockerEndpoint, containers};
use std::os::unix::fs::PermissionsExt;

#[test]
fn containers_are_listed_without_the_state_field() {
    let dir = tempfile::tempdir().unwrap();
    let docker = dir.path().join("docker");
    std::fs::write(
        &docker,
        r#"#!/bin/sh
case "$*" in
*.State*)
  echo "Template parsing error: template: :1:110: executing \"\" at <.State>: can't evaluate field State in type *formatter.containerContext" >&2
  exit 1 ;;
esac
echo '{"ID":"a1","Names":"web","Image":"nginx","Command":"\"nginx\"","Status":"Up 2 hours (Paused)","Ports":"","CreatedAt":"","Labels":"","Mounts":"","Networks":"bridge"}'
"#,
    )
    .unwrap();
    std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o755)).unwrap();
    // The only test of this binary, so no other thread reads the environment.
    unsafe { std::env::set_var("OPENIDEA_DOCKER", &docker) };
    let listed = containers(&DockerEndpoint::default(), &[]).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!((listed[0].name.as_str(), listed[0].state.as_str()), ("web", "paused"));
}
