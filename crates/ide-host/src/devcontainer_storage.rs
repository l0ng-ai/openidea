//! Named storage for an opted-in dev container. The key is the canonical configuration
//! path from `project_override_key`, never a container id (which changes on rebuild).

use std::io;
use std::path::{Path, PathBuf};

fn preference(data: &Path, key: &str) -> io::Result<PathBuf> {
    if key.is_empty() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(data.join("devcontainer-storage").join(blake3::hash(key.as_bytes()).to_hex().as_str()))
}

/// Only a local opt-in can enable storage. The value is the remote home observed
/// when enabling it, never a path supplied by the project configuration.
pub fn saved_home(data: &Path, key: &str) -> io::Result<Option<String>> {
    match std::fs::read_to_string(preference(data, key)?) {
        Ok(home) if mount_args(key, &home).is_some() => Ok(Some(home)),
        Ok(_) => Err(io::ErrorKind::InvalidData.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Disabling never deletes the volumes. Removal is a separate confirmed action.
pub fn set_home(data: &Path, key: &str, home: Option<&str>) -> io::Result<()> {
    use std::io::Write;
    let path = preference(data, key)?;
    let Some(home) = home else {
        return match std::fs::remove_file(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        };
    };
    if mount_args(key, home).is_none() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let dir = data.join("devcontainer-storage");
    std::fs::create_dir_all(&dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(home.as_bytes())?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

const DIRECTORIES: [(&str, &str); 5] = [
    ("config", ".openidea/config"),
    ("data", ".openidea/data"),
    ("npm", ".npm-global"),
    ("claude", ".claude"),
    ("codex", ".codex"),
];

/// Removal uses the same names even when the user or container no longer exists.
pub fn names(key: &str) -> [String; DIRECTORIES.len()] {
    let id = blake3::hash(key.as_bytes()).to_hex();
    DIRECTORIES.map(|(suffix, _)| format!("openidea-{id}-{suffix}"))
}

/// The CLI parses comma-separated mount specifications even with separate argv entries.
/// Use the remote user's actual Linux home, not the local user's or an inferred `/home/user`.
pub fn mount_args(key: &str, home: &str) -> Option<Vec<String>> {
    if key.is_empty()
        || !home.starts_with('/')
        || home.split('/').skip(1).any(|part| matches!(part, "" | "." | ".."))
        || home.chars().any(|c| c.is_control() || matches!(c, ',' | '=' | '$' | '"' | '\\'))
    {
        return None;
    }
    let mut args = Vec::new();
    for (name, (_, directory)) in names(key).into_iter().zip(DIRECTORIES) {
        args.push("--mount".to_owned());
        args.push(format!("type=volume,source={name},target={home}/{directory}"));
    }
    Some(args)
}

/// Build non-recursive chown arguments only after checking Docker inspect output.
/// Probe lines: HOME, id -u, id -g. Mount columns: Type, Name, Destination, RW.
pub fn verified_owner(key: &str, probe: &str, mounts: &str) -> Option<Vec<String>> {
    let mut lines = probe.lines();
    let home = lines.next()?;
    let uid = lines.next()?.parse::<u32>().ok()?;
    let gid = lines.next()?.parse::<u32>().ok()?;
    if lines.next().is_some() || uid == u32::MAX || gid == u32::MAX {
        return None;
    }
    mount_args(key, home)?;
    let mut args = vec![format!("{uid}:{gid}")];
    for (name, (_, directory)) in names(key).into_iter().zip(DIRECTORIES) {
        let dest = format!("{home}/{directory}");
        let expected = format!("volume\t{name}\t{dest}\ttrue");
        if !mounts.lines().any(|row| row == expected) {
            return None;
        }
        args.push(dest);
    }
    Some(args)
}

/// Docker create can silently reuse an existing name. Check the ownership label
/// after creation and again before removing any volume in this configuration.
pub const OWNER_LABEL: &str = "io.openidea.devcontainer.storage";

/// Input is docker volume ls formatted as Name, tab, owner label. Missing volumes
/// are fine on retry, but a name collision must abort the entire removal plan.
pub fn owned_volumes(key: &str, listed: &str) -> Option<Vec<String>> {
    if key.is_empty() {
        return None;
    }
    let expected = names(key);
    let mut owned = Vec::new();
    for row in listed.lines() {
        let (name, label) = row.split_once("\t")?;
        if expected.iter().any(|candidate| candidate == name) {
            if label != name || owned.iter().any(|seen| seen == name) {
                return None;
            }
            owned.push(name.to_owned());
        }
    }
    Some(owned)
}

pub fn can_remove(data: &Path, key: &str) -> io::Result<bool> {
    Ok(saved_home(data, key)?.is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_opt_in_is_per_configuration_and_rejects_invalid_updates() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let data = dir.path();
        assert_eq!(saved_home(data, "a")?, None);
        set_home(data, "a", Some("/home/node"))?;
        assert_eq!(saved_home(data, "b")?, None);
        assert!(set_home(data, "a", Some("/home/../root")).is_err());
        assert_eq!(saved_home(data, "a")?.as_deref(), Some("/home/node"));
        set_home(data, "a", None)?;
        set_home(data, "a", None)?;
        assert_eq!(saved_home(data, "a")?, None);
        Ok(())
    }

    #[test]
    fn duplicate_volume_rows_do_not_count_as_distinct_mounts() {
        let name = &names("a")[0];
        let repeated = format!("{name}\t{name}\n").repeat(DIRECTORIES.len());
        assert!(owned_volumes("a", &repeated).is_none());
    }

    #[test]
    fn removal_requires_an_exact_name_and_matching_owner_label() {
        let [first, second, ..] = names("a");
        let other = &names("b")[0];
        let listed = format!("{other}\t{other}\n{first}\t{first}\n");
        let owned = owned_volumes("a", &listed).unwrap();
        assert_eq!(owned, std::slice::from_ref(&first));
        assert!(owned_volumes("a", &format!("{listed}{second}\t\n")).is_none());
        assert!(owned_volumes("a", &format!("{second}\t{first}")).is_none());
        assert!(owned_volumes("", "").is_none());
        assert!(owned_volumes("a", "").unwrap().is_empty());
    }

    #[test]
    fn configuration_scopes_storage_across_rebuilds() {
        let key = "/work/a/devcontainer.json";
        let first = mount_args(key, "/home/node").unwrap();
        assert_eq!(first, mount_args(key, "/home/node").unwrap());
        assert_eq!(first.len(), 10);
        let (pairs, remainder) = first.as_chunks::<2>();
        assert!(remainder.is_empty());
        for (pair, name) in pairs.iter().zip(names(key)) {
            assert_eq!(pair[0], "--mount");
            assert!(pair[1].starts_with(&format!("type=volume,source={name},target=/home/node/")));
            assert!(!names("/work/b/devcontainer.json").contains(&name));
        }
    }

    #[test]
    fn removal_requires_disabled_storage_and_allows_retry() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let data = dir.path();
        set_home(data, "a", Some("/home/node"))?;
        assert!(!can_remove(data, "a")?);
        assert!(can_remove(data, "b")?);
        set_home(data, "a", None)?;
        assert!(can_remove(data, "a")?);
        assert!(can_remove(data, "a")?);
        Ok(())
    }

    #[test]
    fn invalid_homes_never_produce_mounts() {
        for home in ["", "/", "relative", "/a/../b", "/a,b", "/a\nb", "/${localEnv:HOME}"] {
            assert!(mount_args("a", home).is_none());
        }
    }

    #[test]
    fn ownership_requires_exact_writable_volumes_and_remote_identity() {
        let probe = "/custom/home\n1001\n1002\n";
        let mounts = names("a")
            .into_iter()
            .zip(DIRECTORIES)
            .map(|(name, (_, dir))| format!("volume\t{name}\t/custom/home/{dir}\ttrue\n"))
            .collect::<String>();
        assert_eq!(verified_owner("a", probe, &mounts).unwrap()[0], "1001:1002");
        assert!(verified_owner("b", probe, &mounts).is_none());
        assert!(verified_owner("a", probe, &mounts.replacen("true", "false", 1)).is_none());
        assert!(verified_owner("a", probe, &mounts.replacen("volume", "bind", 1)).is_none());
        assert!(verified_owner("a", "/custom/home\n1001\n-1\n", &mounts).is_none());
    }
}
