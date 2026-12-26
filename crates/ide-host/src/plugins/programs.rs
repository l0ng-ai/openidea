//! Inspect and renew existing process approvals from Settings and interactive calls. Execution always
//! goes through the normal pin checks, including after a successful renewal.

use super::{LoadedPlugin, PluginHost, PluginProgram};
use ide_core::{IdeError, IdeResult};
use ide_extension::Capability;
use ide_extension::ledger::{self, BinaryGrant, Ledger, Subject};
use ide_language::ProgramPin;
use ide_plugin::ProgramChange;
use std::path::Path;

pub(super) fn scoped_pin(
    ledger: &Ledger,
    subject: &Subject,
    cap: &Capability,
    root: Option<&Path>,
) -> Option<BinaryGrant> {
    let grant = ledger.get(subject).filter(|g| g.confirmed && g.has(cap))?;
    let pins = match root {
        Some(root) => grant.project_binaries.get(root)?,
        None => &grant.binaries,
    };
    pins.get(&cap.to_string()).cloned()
}

// Bind the confirmation to both versions and the exact project. A new selection
// in another window or another upgrade while the dialog is open invalidates it.
pub(super) fn revision(
    subject: &Subject,
    cap: &Capability,
    root: Option<&Path>,
    previous: &BinaryGrant,
    current: &BinaryGrant,
) -> IdeResult<String> {
    let data = serde_json::to_vec(&(subject, cap.to_string(), root, previous, &current.hash))
        .map_err(|e| IdeError::invalid(e.to_string()))?;
    Ok(blake3::hash(&data).to_hex().to_string())
}

pub(super) fn inspect_file(previous: &BinaryGrant) -> Option<BinaryGrant> {
    let path = &previous.path;
    let current = ledger::approve_program(path).ok()?;
    (current.path == *path && path.to_str().is_some_and(|s| !s.chars().any(char::is_control))).then_some(current)
}

pub(super) fn describe(
    cap: &Capability,
    root: Option<&Path>,
    previous: &BinaryGrant,
    current: &BinaryGrant,
) -> IdeResult<ProgramChange> {
    let old = previous.info.as_ref();
    let new = current.info.as_ref().ok_or_else(|| IdeError::invalid("Cannot inspect executable metadata"))?;
    Ok(ProgramChange {
        capability: cap.to_string(),
        path: previous.path.to_string_lossy().into_owned(),
        project: root.is_some(),
        approved_ms: old.map(|i| i.approved_ms),
        previous_size: old.map(|i| i.size),
        previous_modified_ms: old.and_then(|i| i.modified_ms),
        size: new.size,
        modified_ms: new.modified_ms,
    })
}

pub(super) fn replace_pin(
    ledger: &mut Ledger,
    subject: &Subject,
    cap: &Capability,
    root: Option<&Path>,
    previous: &BinaryGrant,
    current: BinaryGrant,
) -> IdeResult<ProgramPin> {
    if scoped_pin(ledger, subject, cap, root).as_ref() != Some(previous) || previous.path != current.path {
        return Err(IdeError::invalid("The executable or its permission changed. Review it again."));
    }
    let before = ledger.get(subject).cloned();
    let pin = ProgramPin { path: current.path.clone(), hash: current.hash.clone() };
    if let Some(root) = root {
        ledger.set_project_binary(subject, cap, root, Some(current));
    } else {
        ledger.set_binary(subject, cap, current);
    }
    if let Err(error) = ledger.save() {
        ledger.restore(subject, before);
        return Err(error.into());
    }
    Ok(pin)
}

impl LoadedPlugin {
    pub(super) fn check_program_declared(&self, cap: &Capability) -> IdeResult<()> {
        if !self.manifest().declares(cap) && !self.meta.lock().declared_extra.contains(cap) {
            return Err(IdeError::invalid("undeclared process capability"));
        }
        Ok(())
    }
}

impl PluginHost {
    pub fn inspect_program(&self, id: &str, program: &str, root: Option<&Path>) -> IdeResult<Option<PluginProgram>> {
        let plugin = self.get(id)?;
        let cap = Capability::Process(program.to_owned());
        plugin.check_program_declared(&cap)?;
        let subject = plugin.subject();
        let (previous, inherited) = {
            let ledger = self.ledger.lock();
            if let Some(pin) = scoped_pin(&ledger, &subject, &cap, root) {
                (pin, false)
            } else if root.is_some()
                && let Some(global) = scoped_pin(&ledger, &subject, &cap, None)
            {
                (global, true)
            } else {
                return Ok(None);
            }
        };
        let path = previous.path.clone().into();
        Ok(Some(match inspect_file(&previous) {
            Some(current) if previous.same_file(&current) => PluginProgram::Ready { path },
            // Show the effective path, but only offer repairs in the owning scope.
            _ if inherited => return Ok(None),
            None => PluginProgram::Unavailable { path },
            Some(current) => PluginProgram::Changed {
                path,
                change: describe(&cap, root, &previous, &current)?,
                revision: revision(&subject, &cap, root, &previous, &current)?,
            },
        }))
    }

    pub fn reapprove_program(&self, id: &str, program: &str, root: Option<&Path>, expected: &str) -> IdeResult<()> {
        let _guard = self.lifecycle.lock();
        let plugin = self.get(id)?;
        self.check_not_uninstalling(&plugin)?;
        let cap = Capability::Process(program.to_owned());
        plugin.check_program_declared(&cap)?;
        let subject = plugin.subject();
        let stale = || IdeError::invalid("The executable or its permission changed. Review it again.");
        let previous = scoped_pin(&self.ledger.lock(), &subject, &cap, root).ok_or_else(stale)?;
        let current = inspect_file(&previous).ok_or_else(stale)?;
        if previous.same_file(&current) || revision(&subject, &cap, root, &previous, &current)? != expected {
            return Err(stale());
        }
        {
            let mut ledger = self.ledger.lock();
            replace_pin(&mut ledger, &subject, &cap, root, &previous, current)?;
            self.refresh_pins(&ledger);
        }
        self.languages.invalidate();
        self.changed();
        Ok(())
    }
}
