//! Android Virtual Devices for the run device chooser: the AVDs the emulator knows
//! (`emulator -list-avds` plus their `config.ini`), which running emulator is which AVD,
//! starting (and cold booting) and stopping emulators, and Wi-Fi debugging pairing.

use crate::Adb;
#[cfg(test)]
use crate::AdbEndpoint;
use crate::process;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// `emulator -list-avds` only reads folders.
const LIST: Duration = Duration::from_secs(20);
/// `adb emu …` talks to the emulator's console.
const CONSOLE: Duration = Duration::from_secs(10);
/// `adb pair` / `adb connect` wait for the network.
const NETWORK: Duration = Duration::from_secs(30);

/// One AVD of `emulator -list-avds`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Avd {
    /// What `emulator -avd` takes (`Pixel_9_API_35`).
    pub name: String,
    /// `avd.ini.displayname` (`Pixel 9 API 35`), else the name with `_` as spaces.
    pub display_name: String,
    /// From the `target` or system image (`android-35`).
    pub api_level: Option<u32>,
    /// The hardware profile (`hw.device.name`, `pixel_9`).
    pub device: Option<String>,
    /// The `emulator-NNNN` serial when it is running (matched by `list_avds`).
    pub serial: Option<String>,
    /// The adb source this AVD was listed from (set by the host/Tauri layer).
    #[serde(default)]
    pub source: String,
}

/// Where AVDs live: `ANDROID_AVD_HOME`, else `$ANDROID_USER_HOME/avd`, else
/// `$ANDROID_SDK_HOME/.android/avd` (deprecated), else `~/.android/avd`.
pub fn avd_home(env: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let set = |k: &str| env(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    set("ANDROID_AVD_HOME")
        .or_else(|| set("ANDROID_USER_HOME").map(|p| p.join("avd")))
        .or_else(|| set("ANDROID_SDK_HOME").map(|p| p.join(".android").join("avd")))
        .or_else(|| set(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(|p| p.join(".android").join("avd")))
}

/// `key=value` lines of an AVD `.ini`, trimmed.
fn ini_value<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    text.lines().find_map(|line| {
        let (k, v) = line.split_once('=')?;
        (k.trim() == key).then(|| v.trim()).filter(|v| !v.is_empty())
    })
}

/// `android-35` → 35; also inside a system image path (`system-images/android-35/google_apis/…`)
/// and an add-on target (`Google Inc.:Google APIs:35`).
fn api_level(text: &str) -> Option<u32> {
    if let Some(i) = text.find("android-") {
        let digits: String = text[i + "android-".len()..].chars().take_while(char::is_ascii_digit).collect();
        if let Ok(level) = digits.parse() {
            return Some(level);
        }
    }
    text.rsplit(':').next().and_then(|last| last.trim().parse().ok())
}

/// The details of AVD `name` under `home`: `<name>.ini` (its folder and target) and the
/// folder's `config.ini`. Missing files or fields leave the defaults.
pub fn read_avd(home: &Path, name: &str) -> Avd {
    let ini = std::fs::read_to_string(home.join(format!("{name}.ini"))).unwrap_or_default();
    // A relative `path=` (avdmanager can write one) is relative to the AVD home; `join` keeps an absolute one.
    let folder = ini_value(&ini, "path").map(|p| home.join(p)).unwrap_or_else(|| home.join(format!("{name}.avd")));
    let config = std::fs::read_to_string(folder.join("config.ini"))
        .or_else(|_| std::fs::read_to_string(home.join(format!("{name}.avd")).join("config.ini")))
        .unwrap_or_default();
    let display_name =
        ini_value(&config, "avd.ini.displayname").map(str::to_owned).unwrap_or_else(|| name.replace('_', " "));
    let api_level = ini_value(&ini, "target")
        .or_else(|| ini_value(&config, "target"))
        .and_then(api_level)
        .or_else(|| ini_value(&config, "image.sysdir.1").and_then(api_level));
    Avd {
        name: name.to_owned(),
        display_name,
        api_level,
        device: ini_value(&config, "hw.device.name").map(str::to_owned),
        serial: None,
        source: String::new(),
    }
}

/// AVD names in `emulator -list-avds` output; skips its `INFO` / `WARNING` chatter.
pub fn parse_avd_names(output: &str) -> Vec<String> {
    output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.contains(' ') && !l.contains('|'))
        .map(str::to_owned)
        .collect()
}

/// The AVDs `emulator` lists, with details from `home`, each matched against the running
/// emulators `running` (`(serial, AVD name)`).
pub fn list_avds(emulator: &Path, home: Option<&Path>, running: &[(String, String)]) -> IdeResult<Vec<Avd>> {
    let mut cmd = Command::new(emulator);
    cmd.arg("-list-avds");
    let out = process::run(cmd, LIST, None)?;
    if !out.success {
        return Err(IdeError::unavailable(format!("emulator -list-avds failed: {}", out.stderr.trim())));
    }
    Ok(parse_avd_names(&out.stdout)
        .into_iter()
        .map(|name| {
            let mut avd = match home {
                Some(home) => read_avd(home, &name),
                None => Avd {
                    display_name: name.replace('_', " "),
                    name: name.clone(),
                    api_level: None,
                    device: None,
                    serial: None,
                    source: String::new(),
                },
            };
            avd.serial = running.iter().find(|(_, n)| *n == name).map(|(s, _)| s.clone());
            avd
        })
        .collect())
}

/// The AVD an emulator runs (`adb -s emulator-5554 emu avd name`): its first line, before `OK`.
#[cfg(test)]
pub fn emulator_avd_name(adb: &Path, serial: &str) -> Option<String> {
    emulator_avd_name_on(&Adb::from_program(adb, AdbEndpoint::local()), serial)
}

/// [`emulator_avd_name`] through `adb`'s endpoint.
pub fn emulator_avd_name_on(adb: &Adb, serial: &str) -> Option<String> {
    let mut cmd = adb.serial(serial);
    cmd.args(["emu", "avd", "name"]);
    let out = process::run(cmd, CONSOLE, None).ok().filter(|o| o.success)?;
    out.stdout.lines().map(str::trim).find(|l| !l.is_empty() && *l != "OK").map(str::to_owned)
}

/// Asks emulator `serial` to quit (`adb -s emulator-NNNN emu kill`).
#[cfg(test)]
pub fn stop_emulator(adb: &Path, serial: &str) -> IdeResult<()> {
    stop_emulator_on(&Adb::from_program(adb, AdbEndpoint::local()), serial)
}

/// [`stop_emulator`] through `adb`'s endpoint.
pub fn stop_emulator_on(adb: &Adb, serial: &str) -> IdeResult<()> {
    if !serial.starts_with("emulator-") {
        return Err(IdeError::invalid(format!("{serial} is not an emulator")));
    }
    let mut cmd = adb.serial(serial);
    cmd.args(["emu", "kill"]);
    let out = process::run(cmd, CONSOLE, None)?;
    let text = format!("{}{}", out.stdout, out.stderr);
    if out.success && !text.contains("error:") {
        Ok(())
    } else {
        Err(IdeError::unavailable(format!("adb emu kill failed: {}", text.trim())))
    }
}

/// `host:port` with a non-empty host and a port number; refuses anything adb would read as an option.
fn address(value: &str) -> IdeResult<&str> {
    let value = value.trim();
    let ok = value.rsplit_once(':').is_some_and(|(host, port)| {
        !host.is_empty()
            && !host.starts_with('-')
            && !host.contains(char::is_whitespace)
            && port.parse::<u16>().is_ok_and(|p| p > 0)
    });
    if ok { Ok(value) } else { Err(IdeError::invalid(format!("'{value}' is not a host:port address"))) }
}

/// Pairs with a device showing Wireless debugging's "Pair device with pairing code"
/// (`adb pair host:port code`). adb exits 0 on a wrong code, so its answer is read.
#[cfg(test)]
pub fn pair(adb: &Path, pairing_address: &str, code: &str) -> IdeResult<String> {
    pair_on(&Adb::from_program(adb, AdbEndpoint::local()), pairing_address, code)
}

/// [`pair`] through `adb`'s endpoint.
pub fn pair_on(adb: &Adb, pairing_address: &str, code: &str) -> IdeResult<String> {
    let target = address(pairing_address)?;
    let code = code.trim();
    if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
        return Err(IdeError::invalid("the pairing code is the 6 digits the device shows"));
    }
    let mut cmd = adb.command();
    cmd.args(["pair", target, code]);
    let out = process::run(cmd, NETWORK, None)?;
    let text = format!("{}\n{}", out.stdout.trim(), out.stderr.trim());
    match text.lines().find(|l| l.contains("Successfully paired")) {
        Some(line) if out.success => Ok(line.trim().to_owned()),
        _ => Err(IdeError::unavailable(failure_line(&text).unwrap_or_else(|| "adb pair failed".to_owned()))),
    }
}

/// Connects to a paired device (`adb connect host:port`). adb exits 0 when it cannot
/// connect, so its answer is read.
#[cfg(test)]
pub fn connect(adb: &Path, connect_address: &str) -> IdeResult<String> {
    connect_on(&Adb::from_program(adb, AdbEndpoint::local()), connect_address)
}

/// [`connect`] through `adb`'s endpoint.
pub fn connect_on(adb: &Adb, connect_address: &str) -> IdeResult<String> {
    let target = address(connect_address)?;
    let mut cmd = adb.command();
    cmd.args(["connect", target]);
    let out = process::run(cmd, NETWORK, None)?;
    let text = format!("{}\n{}", out.stdout.trim(), out.stderr.trim());
    match text.lines().find(|l| l.trim_start().starts_with("connected to") || l.contains("already connected to")) {
        Some(line) if out.success => Ok(line.trim().to_owned()),
        _ => Err(IdeError::unavailable(failure_line(&text).unwrap_or_else(|| "adb connect failed".to_owned()))),
    }
}

fn failure_line(text: &str) -> Option<String> {
    text.lines().map(str::trim).find(|l| !l.is_empty()).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn avd_home_follows_the_sdk_variables() {
        fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
            move |k| pairs.iter().find(|(key, _)| *key == k).map(|(_, v)| OsString::from(v))
        }
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        assert_eq!(avd_home(env(&[(home, "/h")])), Some(PathBuf::from("/h/.android/avd")));
        assert_eq!(
            avd_home(env(&[(home, "/h"), ("ANDROID_SDK_HOME", "/sdkhome")])),
            Some(PathBuf::from("/sdkhome/.android/avd"))
        );
        assert_eq!(
            avd_home(env(&[(home, "/h"), ("ANDROID_SDK_HOME", "/s"), ("ANDROID_USER_HOME", "/u")])),
            Some(PathBuf::from("/u/avd"))
        );
        assert_eq!(
            avd_home(env(&[(home, "/h"), ("ANDROID_USER_HOME", "/u"), ("ANDROID_AVD_HOME", "/avds")])),
            Some(PathBuf::from("/avds"))
        );
        assert_eq!(avd_home(env(&[("ANDROID_AVD_HOME", "")])), None, "an empty variable does not count");
    }

    #[test]
    fn list_avds_output_skips_emulator_chatter() {
        let out = "INFO    | Storing crashdata in: /tmp/x\nPixel_9_API_35\n\nSmall_Phone\r\nWARNING | something\n";
        assert_eq!(parse_avd_names(out), ["Pixel_9_API_35", "Small_Phone"]);
        assert!(parse_avd_names("").is_empty());
    }

    #[test]
    fn avd_details_come_from_its_ini_files_and_survive_missing_fields() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        // A full AVD whose folder lies elsewhere (`path=`).
        let elsewhere = home.join("elsewhere").join("Pixel_9.avd");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(
            home.join("Pixel_9.ini"),
            format!("avd.ini.encoding=UTF-8\npath={}\ntarget=android-35\n", elsewhere.display()),
        )
        .unwrap();
        std::fs::write(
            elsewhere.join("config.ini"),
            "avd.ini.displayname=Pixel 9 API 35\nhw.device.name=pixel_9\nimage.sysdir.1=system-images/android-35/google_apis/arm64-v8a/\n",
        )
        .unwrap();
        let avd = read_avd(home, "Pixel_9");
        assert_eq!(avd.display_name, "Pixel 9 API 35");
        assert_eq!(avd.api_level, Some(35));
        assert_eq!(avd.device.as_deref(), Some("pixel_9"));

        // No `<name>.ini`, a config.ini with only the system image.
        std::fs::create_dir_all(home.join("Bare_Tablet.avd")).unwrap();
        std::fs::write(
            home.join("Bare_Tablet.avd/config.ini"),
            "image.sysdir.1 = system-images/android-34/default/x86_64/\n",
        )
        .unwrap();
        let avd = read_avd(home, "Bare_Tablet");
        assert_eq!((avd.display_name.as_str(), avd.api_level, avd.device), ("Bare Tablet", Some(34), None));

        // A relative `path=` is relative to the AVD home, not the working directory.
        std::fs::create_dir_all(home.join("rel/Small.avd")).unwrap();
        std::fs::write(home.join("Small.ini"), "path=rel/Small.avd\n").unwrap();
        std::fs::write(home.join("rel/Small.avd/config.ini"), "avd.ini.displayname=Small Phone\n").unwrap();
        assert_eq!(read_avd(home, "Small").display_name, "Small Phone");

        // Nothing on disk at all.
        let avd = read_avd(home, "Ghost");
        assert_eq!((avd.display_name.as_str(), avd.api_level), ("Ghost", None));

        // An add-on target.
        assert_eq!(api_level("Google Inc.:Google APIs:33"), Some(33));
        assert_eq!(api_level("android-Baklava"), None);
    }

    #[test]
    fn addresses_are_host_and_port_only() {
        assert_eq!(address(" 192.168.1.5:37123 ").unwrap(), "192.168.1.5:37123");
        assert!(address("[fe80::1]:5555").is_ok());
        for bad in ["192.168.1.5", ":5555", "-h:5555", "host:0", "host:99999", "a b:5555", ""] {
            assert!(address(bad).is_err(), "{bad}");
        }
    }

    #[cfg(unix)]
    mod fake {
        use super::super::*;
        use std::os::unix::fs::PermissionsExt;

        /// A scripted adb / emulator that prints `body` (a shell script) and logs its arguments.
        pub fn tool(dir: &Path, name: &str, body: &str) -> PathBuf {
            let path = dir.join(name);
            std::fs::write(&path, format!("#!/bin/sh\necho \"$@\" >> '{}.args'\n{body}", path.display())).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn args(tool: &Path) -> String {
            std::fs::read_to_string(format!("{}.args", tool.display())).unwrap_or_default()
        }

        #[test]
        fn running_avds_are_matched_to_their_emulator() {
            let dir = tempfile::tempdir().unwrap();
            let emulator = tool(dir.path(), "emulator", "printf 'Pixel_9\\nSmall_Phone\\nTablet\\n'\n");
            let running =
                [("emulator-5554".to_owned(), "Pixel_9".to_owned()), ("emulator-5556".to_owned(), "Tablet".to_owned())];
            let avds = list_avds(&emulator, Some(dir.path()), &running).unwrap();
            let serials: Vec<_> = avds.iter().map(|a| (a.name.as_str(), a.serial.as_deref())).collect();
            assert_eq!(
                serials,
                [("Pixel_9", Some("emulator-5554")), ("Small_Phone", None), ("Tablet", Some("emulator-5556"))]
            );
            assert_eq!(args(&emulator).trim(), "-list-avds");
            // No AVDs.
            let empty = tool(dir.path(), "empty-emulator", "exit 0\n");
            assert!(list_avds(&empty, None, &[]).unwrap().is_empty());
            // A broken emulator says so.
            let broken = tool(dir.path(), "broken-emulator", "echo 'boom' >&2\nexit 1\n");
            assert!(list_avds(&broken, None, &[]).unwrap_err().message.contains("boom"));
        }

        #[test]
        fn emulator_console_name_and_kill() {
            let dir = tempfile::tempdir().unwrap();
            let adb = tool(
                dir.path(),
                "adb",
                "case \"$*\" in\n*'avd name'*) printf 'Pixel_9\\r\\nOK\\r\\n';;\n*kill*) printf 'OK: killing emulator, bye bye\\r\\n';;\nesac\n",
            );
            assert_eq!(emulator_avd_name(&adb, "emulator-5554").as_deref(), Some("Pixel_9"));
            stop_emulator(&adb, "emulator-5554").unwrap();
            assert!(args(&adb).contains("-s emulator-5554 emu kill"));
            assert!(stop_emulator(&adb, "R5GL72BXTLY").is_err(), "only emulators are killed");
            let offline = tool(dir.path(), "adb-offline", "echo 'error: device offline' >&2\nexit 1\n");
            assert_eq!(emulator_avd_name(&offline, "emulator-5554"), None);
            assert!(stop_emulator(&offline, "emulator-5554").is_err());
        }

        #[test]
        fn pairing_reads_adbs_answer_not_its_exit_code() {
            let dir = tempfile::tempdir().unwrap();
            let ok = tool(dir.path(), "adb-ok", "echo 'Successfully paired to 192.168.1.5:37123 [guid=adb-X]'\n");
            assert!(pair(&ok, "192.168.1.5:37123", "123456").unwrap().starts_with("Successfully paired"));
            assert!(args(&ok).contains("pair 192.168.1.5:37123 123456"));
            let wrong = tool(dir.path(), "adb-wrong", "echo 'Failed: Wrong password or connection was dropped.'\n");
            assert_eq!(
                pair(&wrong, "192.168.1.5:37123", "000000").unwrap_err().message,
                "Failed: Wrong password or connection was dropped."
            );
            assert!(pair(&ok, "192.168.1.5:37123", "12ab").is_err(), "digits only");
            assert!(pair(&ok, "192.168.1.5:37123", "12345").is_err(), "6 digits");
            assert!(pair(&ok, "192.168.1.5:37123", "1234567").is_err(), "6 digits");
            assert!(pair(&ok, "--help", "123456").is_err());

            let connected = tool(dir.path(), "adb-conn", "echo 'connected to 192.168.1.5:40000'\n");
            assert_eq!(connect(&connected, "192.168.1.5:40000").unwrap(), "connected to 192.168.1.5:40000");
            let again = tool(dir.path(), "adb-again", "echo 'already connected to 192.168.1.5:40000'\n");
            assert!(connect(&again, "192.168.1.5:40000").is_ok());
            let refused = tool(dir.path(), "adb-refused", "echo 'failed to connect to 192.168.1.5:40000'\n");
            assert_eq!(
                connect(&refused, "192.168.1.5:40000").unwrap_err().message,
                "failed to connect to 192.168.1.5:40000"
            );
        }
    }
}
