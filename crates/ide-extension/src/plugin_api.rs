//! APIs a plugin exposes to other plugins (`[[exports]]`), and the APIs a
//! plugin calls (`apis` of a `[[depends]]` entry).

use crate::capability::{Capability, Risk};
use crate::manifest::validate_item_id;
use crate::plugin_point::owns_id;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

const MAX_METHODS: usize = 64;
/// The longest `description`, in characters.
const MAX_DESCRIPTION: usize = 500;

/// `[[exports]]`: an API other plugins may call.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportDecl {
    /// `<plugin id>.<name>`.
    pub id: String,
    /// The API's own version, `1.0` or `1.0.0`.
    pub version: String,
    /// What the API gives access to, for the user who grants it.
    pub description: String,
    /// What callers may call.
    pub methods: Vec<String>,
    /// The only capabilities the plugin's code may use while it answers a call.
    #[serde(default)]
    pub uses: Vec<Capability>,
    /// Raises [`risk`](Self::risk) above what `uses` gives.
    #[serde(default, rename = "risk")]
    pub declared_risk: Option<Risk>,
}

impl ExportDecl {
    /// The highest risk among `uses`, or the declared one when that is higher.
    pub fn risk(&self) -> Risk {
        self.uses_risk().max(self.declared_risk.unwrap_or(Risk::Low))
    }

    fn uses_risk(&self) -> Risk {
        self.uses.iter().map(Capability::risk).max().unwrap_or(Risk::Low)
    }

    /// `version` as a full semantic version.
    pub fn api_version(&self) -> Option<semver::Version> {
        semver::Version::parse(&self.version).or_else(|_| semver::Version::parse(&format!("{}.0", self.version))).ok()
    }

    pub(crate) fn validate(&self, plugin_id: &str) -> Result<(), String> {
        if !owns_id(plugin_id, &self.id) {
            return Err(format!(
                "invalid export {:?}: use \"{plugin_id}.<name>\" with a-z, 0-9, '.', '-', '_' in the name",
                self.id
            ));
        }
        if self.api_version().is_none() {
            return Err(format!("export {}: `version` must be like \"1.0\", got {:?}", self.id, self.version));
        }
        if self.description.trim().is_empty() || self.description.chars().count() > MAX_DESCRIPTION {
            return Err(format!("export {}: `description` must be 1 to {MAX_DESCRIPTION} characters", self.id));
        }
        if self.methods.is_empty() || self.methods.len() > MAX_METHODS {
            return Err(format!("export {}: `methods` must list 1 to {MAX_METHODS} methods", self.id));
        }
        let mut seen = BTreeSet::new();
        for method in &self.methods {
            validate_item_id(method, "method").map_err(|e| format!("export {}: {e}", self.id))?;
            if !seen.insert(method) {
                return Err(format!("export {}: method {method:?} is listed twice", self.id));
            }
        }
        let least = self.uses_risk();
        if self.declared_risk.is_some_and(|declared| declared < least) {
            return Err(format!(
                "export {}: `risk` can only be raised, and its `uses` already make it {}",
                self.id,
                format!("{least:?}").to_lowercase()
            ));
        }
        Ok(())
    }
}

/// Checks `apis` of the `[[depends]]` entry for `dependency`: API id → version requirement.
pub(crate) fn validate_calls(dependency: &str, apis: &BTreeMap<String, String>) -> Result<(), String> {
    for (api, version) in apis {
        if !owns_id(dependency, api) {
            return Err(format!("`depends`: {dependency} can't expose {api:?}: its APIs are \"{dependency}.<name>\""));
        }
        if semver::VersionReq::parse(version).is_err() {
            return Err(format!("`depends`: {version:?} is not a version requirement like \"^1.2\" (API {api})"));
        }
    }
    Ok(())
}
