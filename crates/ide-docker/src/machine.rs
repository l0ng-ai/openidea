//! Podman machines, the virtual machines Podman runs containers in on macOS and Windows: which one an
//! unreachable Podman needs.

use super::process;
use ide_core::container::is_podman;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// One machine of `podman machine list --format json`. A starting one is listed as running too, and
/// Podman killed during a start leaves `Starting` set for good.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Machine {
    name: String,
    running: bool,
    #[serde(default)]
    starting: bool,
    port: u16,
}

/// Why `cli` could not reach its engine, when that is a machine which is not up. `None` leaves the
/// engine's own words.
pub(super) fn off(cli: &Path, said: &str) -> Option<String> {
    if !is_podman(cli) || !said.contains("connect to Podman") || !has_machine() {
        return None;
    }
    let mut cmd = Command::new(cli);
    cmd.args(["machine", "list", "--format", "json"]);
    // A list that failed says nothing about a machine, whatever it printed.
    let out = process::run(cmd, Duration::from_secs(15), None).ok().filter(|out| out.success)?;
    name(&serde_json::from_str::<Vec<Machine>>(&out.stdout).ok()?, said)
}

/// Whether this user has a machine: Podman keeps a JSON file for each. Nobody else gets an extra call.
fn has_machine() -> bool {
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|dir| dir.is_absolute());
    let Some(config) = config.or_else(|| Some(std::env::home_dir()?.join(".config"))) else { return false };
    let entries = |dir: &Path| std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path());
    entries(&config.join("containers/podman/machine"))
        .any(|kind| entries(&kind).any(|file| file.extension().is_some_and(|e| e == "json") && file.is_file()))
}

/// Names the machine whose address Podman `said` it tried. No address, no name.
fn name(machines: &[Machine], said: &str) -> Option<String> {
    let tried: Vec<u16> = said
        .split("127.0.0.1:")
        .skip(1)
        .filter_map(|rest| rest.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok())
        .collect();
    let mut found = machines.iter().filter(|m| tried.contains(&m.port));
    let machine = found.next().filter(|m| !m.name.is_empty() && found.next().is_none())?;
    let state = match (machine.running, machine.starting) {
        (true, false) => return None,
        (true, true) => "starting",
        (false, _) => "not running",
    };
    Some(format!("The Podman machine '{}' is {state}", machine.name))
}

#[cfg(test)]
mod tests {
    use super::*;

    const REFUSED: &str = "Error: unable to connect to Podman socket: failed to connect: dial tcp 127.0.0.1:36565: connect: connection refused: ssh://core@127.0.0.1:36565/run/user/1000/podman/podman.sock";
    const HUNG: &str = "docker did not respond in time";

    fn named(machines: &str, said: &str) -> Option<String> {
        name(&serde_json::from_str::<Vec<Machine>>(machines).unwrap(), said)
    }

    #[test]
    fn a_machine_is_named_only_when_it_is_that_one() {
        let machine = |name: &str, running: bool, starting: bool, port: u16| {
            format!(r#"{{"Name":"{name}","Running":{running},"Starting":{starting},"Port":{port}}}"#)
        };
        let off = machine("work", false, false, 36565);
        let spare = machine("spare", true, true, 3656);
        let two = |a: &str, b: &str| format!("[{a},{b}]");
        assert_eq!(named(&two(&spare, &off), REFUSED).unwrap(), "The Podman machine 'work' is not running");
        let booting = REFUSED.replace("36565", "3656");
        assert_eq!(named(&two(&spare, &off), &booting).unwrap(), "The Podman machine 'spare' is starting");
        // It says nothing about where it hung.
        assert_eq!(named(&two(&spare, &off), HUNG), None);
        // Killed during a start.
        let killed = format!("[{}]", machine("work", false, true, 36565));
        assert_eq!(named(&killed, REFUSED).unwrap(), "The Podman machine 'work' is not running");
        // Another address, none at all, two of them, one that runs, one without a name.
        assert_eq!(named(&two(&spare, &off), &REFUSED.replace("36565", "22")), None);
        assert_eq!(named(&two(&spare, &off), "unable to connect to Podman socket: unix:///run/podman.sock"), None);
        assert_eq!(named(&two(&off, &off), REFUSED), None);
        assert_eq!(named(&format!("[{}]", machine("work", true, false, 36565)), REFUSED), None);
        assert_eq!(named(&format!("[{}]", machine("", false, false, 36565)), REFUSED), None);
        assert!(serde_json::from_str::<Vec<Machine>>(r#"[{"Name":"work","Port":36565}]"#).is_err());
    }
}
