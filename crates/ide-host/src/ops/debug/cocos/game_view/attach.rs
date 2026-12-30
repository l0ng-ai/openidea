//! Hand off a verified Game View to js-debug without forwarding picker metadata.

use super::*;
use ide_core::DebugSessionId;
use ide_dap::LaunchConfig;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    pid: u32,
    port: u16,
    url: String,
}

fn stale() -> IdeError {
    IdeError::unavailable("Game View changed or is already attached. Select the running preview again.")
}

fn take(launch: &mut LaunchConfig) -> IdeResult<Option<(Selection, String)>> {
    let Some(raw) = &launch.extra_json else { return Ok(None) };
    let key = "__cocosGameView";
    if !raw.contains(key) {
        return Ok(None);
    }
    let mut extra: Value = serde_json::from_str(raw).map_err(|_| stale())?;
    let Some(marker) = extra.as_object_mut().and_then(|object| object.remove(key)) else {
        return Ok(None);
    };
    let selected: Selection = serde_json::from_value(marker).map_err(|_| stale())?;
    if launch.request != "attach"
        || launch.adapter != config().debug_adapter
        || extra["type"] != config().game_view.adapter_type
        || selected.pid == 0
        || selected.port == 0
    {
        return Err(stale());
    }
    let socket = extra["websocketAddress"].as_str().ok_or_else(stale)?.to_owned();
    // Game View loads already compiled editor chunks. Keep js-debug's empty workspace
    // default so it reports the verified source breakpoint instead of leaving it
    // provisional. The project's cwd and absolute outFiles still locate the maps.
    extra["__workspaceFolder"] = Value::String(String::new());
    launch.extra_json = Some(extra.to_string());
    Ok(Some((selected, socket)))
}

// Keep only a short-lived record of the script check, never an editor or file
// handle. A project reopened in the same directory is a different window session.
enum Record {
    Verified { project: Weak<crate::Project>, url: String, socket: String, at: Instant },
    Attached(DebugSessionId),
}

static TARGETS: Mutex<BTreeMap<(u32, u16), Record>> = Mutex::new(BTreeMap::new());

pub(super) fn active(host: &Host, pid: u32, port: u16) -> bool {
    let mut records = TARGETS.lock();
    let max_age = Duration::from_millis(config().attach_timeout_ms.into());
    records.retain(|_, record| match record {
        Record::Verified { project, at, .. } => project.strong_count() > 0 && at.elapsed() < max_age,
        Record::Attached(session) => host.debugger.session_suspended(*session).is_some(),
    });
    matches!(records.get(&(pid, port)), Some(Record::Attached(_)))
}

pub(super) fn verified(project: &Arc<crate::Project>, pid: u32, port: u16, page: &cdp::Page) {
    TARGETS.lock().insert(
        (pid, port),
        Record::Verified {
            project: Arc::downgrade(project),
            url: page.url.clone(),
            socket: page.socket.clone(),
            at: Instant::now(),
        },
    );
}

pub(in crate::ops::debug) struct Attaching {
    key: (u32, u16),
    _guard: OwnedMutexGuard<()>,
}

impl Attaching {
    pub(in crate::ops::debug) fn connected(self, session: DebugSessionId) {
        TARGETS.lock().insert(self.key, Record::Attached(session));
    }
}

pub(in crate::ops::debug) async fn begin(
    host: &Host,
    window: &str,
    project: &Arc<crate::Project>,
    launch: &mut LaunchConfig,
) -> IdeResult<Option<Attaching>> {
    let Some((selected, socket)) = take(launch)? else { return Ok(None) };
    let key = (selected.pid, selected.port);
    if !host.local_desktop
        || host.environment.is_remote()
        || launch.cwd.as_deref().is_none_or(|cwd| to_ipc(cwd) != to_ipc(&project.root))
    {
        return Err(stale());
    }
    let guard = target_lock(&socket).lock_owned().await;
    if active(host, key.0, key.1)
        || !matches!(
            TARGETS.lock().get(&key),
            Some(Record::Verified { project: owner, url, socket: seen, .. })
                if owner.ptr_eq(&Arc::downgrade(project)) && url == &selected.url && seen == &socket
        )
    {
        return Err(stale());
    }
    let current = project.clone();
    let instance = host
        .blocking(move || {
            if !eligible(&current) {
                return Err(IdeError::cancelled());
            }
            let instance = creator::find(&current.root).map_err(|_| stale())?.ok_or_else(stale)?;
            if instance.pid != key.0 || instance.port != Some(key.1) || !creator::owns_endpoint(&instance) {
                return Err(stale());
            }
            Ok(instance)
        })
        .await?;
    let http = client()?;
    let page = cdp::select(&http, key.1).await.map_err(|_| stale())?;
    if page.socket != socket || page.url != selected.url {
        return Err(stale());
    }
    tokio::time::timeout(
        Duration::from_millis(config().game_view.probe_timeout_ms),
        cdp::available(&http, key.1, &page),
    )
    .await
    .map_err(|_| stale())?
    .map_err(|_| stale())?;
    if !owned(host, project, &instance).await? || !Arc::ptr_eq(project, &host.project(window)?) {
        return Err(stale());
    }
    project.require_trust()?;
    Ok(Some(Attaching { key, _guard: guard }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picker_identity_is_stripped_before_js_debug_and_plain_node_is_unchanged() {
        let socket = "ws://127.0.0.1:9301/devtools/page/a";
        let mut launch = ide_dap::LaunchConfig {
            name: "Localized display title".into(),
            adapter: config().debug_adapter.clone(),
            request: "attach".into(),
            program: None,
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            elevated: false,
            extra_json: Some(
                serde_json::json!({
                    "type": config().game_view.adapter_type, "websocketAddress":socket
                })
                .to_string(),
            ),
        };

        let original = launch.extra_json.clone();
        assert!(take(&mut launch).unwrap().is_none());
        assert_eq!(launch.extra_json, original);

        let mut args: Value = serde_json::from_str(original.as_deref().unwrap()).unwrap();
        args["__cocosGameView"] = serde_json::json!({"pid":123,"port":9301,"url":"packages://preview"});
        launch.extra_json = Some(args.to_string());
        let (selection, endpoint) = take(&mut launch).unwrap().unwrap();
        assert_eq!((selection.pid, selection.port), (123, 9301));
        assert_eq!(endpoint, socket);
        let forwarded: Value = serde_json::from_str(launch.extra_json.as_deref().unwrap()).unwrap();
        assert!(forwarded.get("__cocosGameView").is_none());
        assert_eq!(forwarded["__workspaceFolder"], "");
        assert_eq!(forwarded["websocketAddress"], socket);
        args["__cocosGameView"]["port"] = serde_json::json!(0);
        launch.extra_json = Some(args.to_string());
        assert!(take(&mut launch).is_err());
    }
}
