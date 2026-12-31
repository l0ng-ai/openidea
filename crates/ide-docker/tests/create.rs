//! The command lines that create networks and volumes.
#![cfg(unix)]

use ide_docker::{DockerEndpoint, DockerObject, create};
use std::os::unix::fs::PermissionsExt;

#[test]
fn networks_and_volumes_are_created_by_name() {
    let dir = tempfile::tempdir().unwrap();
    let (docker, log) = (dir.path().join("docker"), dir.path().join("log"));
    // Like Docker, it creates a volume that exists once more without an error.
    let script = r#"#!/bin/sh
case "$*" in
"inspect --type volume taken") echo '[{"Name":"taken"}]' ;;
inspect*) echo "Error: No such volume" >&2; exit 1 ;;
*) echo "$*" >> LOG ;;
esac
if [ "$*" = "network create taken" ]; then
  echo "Error response from daemon: network with name taken already exists" >&2
  exit 1
fi
"#;
    std::fs::write(&docker, script.replace("LOG", &format!("'{}'", log.display()))).unwrap();
    std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o755)).unwrap();
    // The only test of this binary, so no other thread reads the environment.
    unsafe { std::env::set_var("OPENIDEA_DOCKER", &docker) };
    let create = |object, name| create(&DockerEndpoint::default(), object, name);

    create(DockerObject::Network, "net").unwrap();
    create(DockerObject::Volume, "data").unwrap();
    let taken = |object| create(object, "taken").unwrap_err().message;
    assert_eq!(taken(DockerObject::Network), "network with name taken already exists");
    assert_eq!(taken(DockerObject::Volume), "volume with name taken already exists");
    for (object, name) in [
        (DockerObject::Network, "--internal"),
        (DockerObject::Volume, " "),
        (DockerObject::Container, "web"),
        (DockerObject::Image, "web"),
    ] {
        create(object, name).unwrap_err();
    }
    assert_eq!(
        std::fs::read_to_string(&log).unwrap(),
        "network create net\nvolume create data\nnetwork create taken\n"
    );
}
