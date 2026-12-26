//! Inspect and renew existing process approvals from Settings. Execution always
//! goes through the normal pin checks, including after a successful renewal.

use super::{LoadedPlugin, PluginHost, PluginProgram};
use ide_core::{IdeError, IdeResult};
use ide_extension::Capability;
use ide_extension::ledger::{self, BinaryGrant, Ledger, Subject};
use std::path::Path;

fn scoped_pin(ledger: &Ledger, subject: &Subject, cap: &Capability, root: Option<&Path>) -> Option<BinaryGrant> {
    let grant = ledger.get(subject).filter(|g| g.confirmed && g.has(cap))?;
    let pins = match root {
        Some(root) => grant.project_binaries.get(root)?,
        None => &grant.binaries,
    };
    pins.get(&cap.to_string()).cloned()
}

// Bind the confirmation to both versions and the exact project. A new selection
// in another window or another upgrade while the dialog is open invalidates it.
fn revision(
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

fn inspect_file(previous: &BinaryGrant) -> Option<BinaryGrant> {
    let path = &previous.path;
    let current = ledger::approve_program(path).ok()?;
    (current.path == *path && path.to_str().is_some_and(|s| !s.chars().any(char::is_control))).then_some(current)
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
            Some(current) if previous == current => PluginProgram::Ready { path },
            // Show the effective path, but only offer repairs in the owning scope.
            _ if inherited => return Ok(None),
            None => PluginProgram::Unavailable { path },
            Some(current) => {
                PluginProgram::Changed { path, revision: revision(&subject, &cap, root, &previous, &current)? }
            }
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
        if previous == current || revision(&subject, &cap, root, &previous, &current)? != expected {
            return Err(stale());
        }
        {
            let mut ledger = self.ledger.lock();
            if scoped_pin(&ledger, &subject, &cap, root).as_ref() != Some(&previous) {
                return Err(stale());
            }
            let before = ledger.get(&subject).cloned();
            if let Some(root) = root {
                ledger.set_project_binary(&subject, &cap, root, Some(current));
            } else {
                ledger.set_binary(&subject, &cap, current);
            }
            if let Err(error) = ledger.save() {
                ledger.restore(&subject, before);
                return Err(error.into());
            }
            self.refresh_pins(&ledger);
        }
        self.languages.invalidate();
        self.changed();
        Ok(())
    }
}
