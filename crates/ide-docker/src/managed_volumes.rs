//! Named volumes managed by OpenIDEA. Never force removal of an attached volume.
use super::{DockerEndpoint, IdeError, IdeResult, QUICK, resolve, run};

const LABEL: &str = "io.openidea.devcontainer.storage";

/// Verify all names before deleting anything. A failed removal may be retried:
/// absent volumes are skipped. Docker create can silently reuse an existing name,
/// so check the label both before and after creation.
pub fn reconcile(endpoint: &DockerEndpoint, names: &[String], create: bool) -> IdeResult<()> {
    let ep = resolve(endpoint);
    let listed = run(&ep, &["volume", "ls", "--format", "{{.Name}}"], QUICK)?;
    let mut present = Vec::new();
    for name in names {
        if !name.starts_with("openidea-") || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(IdeError::invalid("Invalid managed volume name".to_owned()));
        }
        let exists = listed.lines().any(|row| row == name);
        if !exists && !create {
            continue;
        }
        present.push((name.as_str(), exists));
    }
    let verify = |name: &str| -> IdeResult<()> {
        let format = format!(r#"{{{{index .Labels "{LABEL}"}}}}"#);
        let owner = run(&ep, &["volume", "inspect", "--format", &format, name], QUICK)?;
        if owner.trim_end() != name {
            return Err(IdeError::invalid(format!("Volume {name} is not managed by OpenIDEA")));
        }
        Ok(())
    };
    for &(name, exists) in &present {
        if exists {
            verify(name)?;
        }
    }
    for (name, exists) in present {
        if !create {
            verify(name)?;
            run(&ep, &["volume", "rm", name], QUICK)?;
        } else if !exists {
            run(&ep, &["volume", "create", "--label", &format!("{LABEL}={name}"), name], QUICK)?;
            verify(name)?;
        }
    }
    Ok(())
}

/// Run after up, before starting the server. Only change the directories `verify` names,
/// and test access again as the actual remote user. A container from before storage was
/// turned on has no such mounts: it is used as it is until it is rebuilt.
pub fn ensure_writable(
    endpoint: &DockerEndpoint,
    container: &str,
    user: Option<&str>,
    verify: impl FnOnce(&str, &str) -> Option<Vec<String>>,
) -> IdeResult<()> {
    if container.len() != 64 || !container.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(IdeError::invalid("Expected a full container id".to_owned()));
    }
    let ep = resolve(endpoint);
    let mut exec = vec!["exec"];
    if let Some(user) = user {
        exec.extend(["--user", user]);
    }
    exec.push(container);
    let mut probe = exec.clone();
    probe.extend(["sh", "-ec", r#"printf "%s\n" "$HOME"; id -u; id -g"#]);
    let identity = run(&ep, &probe, QUICK)?;
    let format = r#"{{range .Mounts}}{{printf "%s\t%s\t%s\t%t\n" .Type .Name .Destination .RW}}{{end}}"#;
    let mounts = run(&ep, &["container", "inspect", "--format", format, container], QUICK)?;
    let Some(args) = verify(&identity, &mounts).filter(|args| args.len() > 1) else {
        tracing::warn!(container, "dev container storage is not mounted; it applies from the next rebuild");
        return Ok(());
    };
    let mut chown = vec!["exec", "--user", "0", container, "chown", "-h"];
    chown.extend(args.iter().map(String::as_str));
    run(&ep, &chown, QUICK)?;
    exec.extend(["sh", "-ec", r#"for dir do test -w "$dir"; test -x "$dir"; done"#, "sh"]);
    exec.extend(args[1..].iter().map(String::as_str));
    run(&ep, &exec, QUICK)?;
    Ok(())
}
