use openidea_plugin::{Error, Event, EventKind, Invocation, Plugin, host, ime, register_plugin};
use serde_json::json;

#[derive(Default)]
struct ImeHostFixture {
    seen: Vec<String>,
}

fn disclosure_json(s: &openidea_plugin::DisclosureState) -> String {
    json!({
        "kind": s.kind,
        "required": s.required,
        "acknowledged": s.acknowledged,
        "version": s.version,
        "text": s.text,
    })
    .to_string()
}

impl Plugin for ImeHostFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "subscribe-focus" => host::subscribe(EventKind::FocusContextChanged).map(|()| None),
            "subscribe-mode" => host::subscribe(EventKind::InputModeChanged).map(|()| None),
            "subscribe-method" => host::subscribe(EventKind::InputMethodChanged).map(|()| None),
            "drain" => Ok(Some(std::mem::take(&mut self.seen).join("\n"))),
            "grants" => Ok(Some(
                json!(
                    ime::capability_grants()?
                        .into_iter()
                        .map(|g| json!({
                            "capability": g.capability,
                            "declared": g.declared,
                            "required": g.required,
                            "optional": g.optional,
                            "granted": g.granted,
                            "consent": g.consent,
                            "disclosure_acknowledged": g.disclosure_acknowledged,
                            "disclosure_version": g.disclosure_version,
                            "reason": g.reason,
                        }))
                        .collect::<Vec<_>>()
                )
                .to_string(),
            )),
            "disclosure" => Ok(Some(disclosure_json(&ime::disclosure_state(arg.unwrap_or("ime.host"))?))),
            "request-disclosure" => Ok(Some(disclosure_json(&ime::request_disclosure(arg.unwrap_or("ime.host"))?))),
            "context" => {
                let c = ime::call_context()?;
                Ok(Some(
                    json!({
                        "seq": c.seq,
                        "focus_epoch": c.focus_epoch,
                        "context_epoch": c.context_epoch,
                        "activation_reason": c.activation_reason,
                        "surface": c.surface.map(|s| json!({
                            "path": s.path,
                            "editor_id": s.editor_id,
                            "window_id": s.window_id,
                            "view_id": s.view_id,
                        })),
                        "workspace_root": c.workspace_root,
                        "project_trusted": c.project_trusted,
                    })
                    .to_string(),
                ))
            }
            "attest" => {
                let a = ime::attest_focus(None)?;
                Ok(Some(
                    json!({
                        "level": a.level,
                        "provenance": a.provenance,
                        "mechanism": a.mechanism,
                        "issuer": a.issuer,
                        "seq": a.seq,
                        "focus_epoch": a.focus_epoch,
                        "context_epoch": a.context_epoch,
                        "surface": a.surface.map(|s| json!({
                            "path": s.path,
                            "editor_id": s.editor_id,
                            "window_id": s.window_id,
                            "view_id": s.view_id,
                        })),
                        "app_id": a.app_id,
                        "window_id": a.window_id,
                        "verification": a.verification,
                    })
                    .to_string(),
                ))
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], _inv: &Invocation) {
        for event in events {
            match event {
                Event::Other { kind, data } => self.seen.push(format!("{kind}:{data}")),
                Event::FocusContextChanged(context) => {
                    self.seen.push(format!(
                        "focus-context-changed:{}",
                        serde_json::to_string(context).expect("focus event serializes")
                    ));
                }
                _ => {}
            }
        }
    }
}

register_plugin!(ImeHostFixture);
