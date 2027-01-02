//! Settings › Editor › Inspections: inspection profiles. `Default` and the
//! user's IDE-level copies live in the IDE (global) settings, `Project Default`
//! and project-level copies in the project's; the project picks which one is in
//! effect. The UI applies the profile to diagnostics. Also Editor › Natural
//! Languages › Spelling (the Typo inspection's dictionaries).

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct InspectionSettings {
    /// Profile in effect for the project: `default`, `project`, or a copy
    /// as `ide:<key>` / `project:<key>`.
    pub profile: String,
    /// The `Default` profile (IDE level): inspection id → override.
    pub default: BTreeMap<String, InspectionOverride>,
    /// The `Project Default` profile (stored with the project).
    pub project: BTreeMap<String, InspectionOverride>,
    /// Description of the `Default` profile.
    pub default_description: String,
    /// Description of the `Project Default` profile.
    pub project_description: String,
    /// Profiles copied at IDE level (global settings), by key.
    pub ide_profiles: BTreeMap<String, CustomInspectionProfile>,
    /// Profiles copied at project level (project settings), by key.
    pub project_profiles: BTreeMap<String, CustomInspectionProfile>,
}

impl Default for InspectionSettings {
    fn default() -> Self {
        Self {
            profile: "default".into(),
            default: BTreeMap::new(),
            project: BTreeMap::new(),
            default_description: String::new(),
            project_description: String::new(),
            ide_profiles: BTreeMap::new(),
            project_profiles: BTreeMap::new(),
        }
    }
}

impl InspectionSettings {
    /// Overrides of the profile in effect; `Default`'s when `profile` names none that exists.
    pub fn active(&self) -> &BTreeMap<String, InspectionOverride> {
        let custom = |level: &str, key: &str| match level {
            "ide" => self.ide_profiles.get(key),
            "project" => self.project_profiles.get(key),
            _ => None,
        };
        match self.profile.as_str() {
            "project" => &self.project,
            id => {
                id.split_once(':').and_then(|(level, key)| custom(level, key)).map_or(&self.default, |p| &p.overrides)
            }
        }
    }

    /// Whether `self` and `other` configure language servers alike: the same profile in effect and
    /// the same overrides in every profile. Profile names and descriptions are Settings-only
    /// metadata and do not reach language servers.
    pub fn same_server_settings(&self, other: &Self) -> bool {
        let same_profiles = |a: &BTreeMap<String, CustomInspectionProfile>,
                             b: &BTreeMap<String, CustomInspectionProfile>| {
            a.len() == b.len()
                && a.iter().all(|(key, profile)| b.get(key).is_some_and(|other| profile.overrides == other.overrides))
        };
        self.profile == other.profile
            && self.default == other.default
            && self.project == other.project
            && same_profiles(&self.ide_profiles, &other.ide_profiles)
            && same_profiles(&self.project_profiles, &other.project_profiles)
    }
}

/// A named profile made with Copy.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomInspectionProfile {
    pub name: String,
    /// Free-text description shown in Settings › Editor › Inspections.
    pub description: String,
    pub overrides: BTreeMap<String, InspectionOverride>,
}

/// Editor › Natural Languages › Spelling.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SpellingSettings {
    /// Application-level dictionary: accepted words (IDE settings).
    pub ide_words: Vec<String>,
    /// Project-level dictionary: accepted words (project settings).
    pub project_words: Vec<String>,
    /// Custom dictionaries: plain word lists or Hunspell `.dic` files.
    pub custom_dictionaries: Vec<String>,
    /// Where "Save '…' to dictionary" writes: `project`, `application`, or a
    /// `spelling.customDictionaries` entry verbatim; empty (the default) is
    /// project when one is open, application otherwise.
    #[specta(optional)]
    pub default_dictionary: Option<String>,
}

/// Changes to one inspection; absent fields keep the inspection's defaults.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct InspectionOverride {
    #[specta(optional)]
    pub enabled: Option<bool>,
    #[specta(optional)]
    pub severity: Option<InspectionLevel>,
    /// The inspection's own options (Typo: `processCode`, `processLiterals`,
    /// `processComments`); absent ones keep their defaults.
    #[specta(optional)]
    pub options: Option<BTreeMap<String, bool>>,
}

/// IDEA's highlighting levels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum InspectionLevel {
    Error,
    Warning,
    WeakWarning,
    ServerProblem,
    Typo,
    /// Reported (Problems, Inspect Code) but not highlighted in the editor.
    None,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overrides_parse_partially() {
        let s: InspectionSettings = serde_json::from_str(
            r#"{"default":{"lsp:ruff":{"enabled":false},"lsp:ruff:F401":{"severity":"weakWarning"}}}"#,
        )
        .unwrap();
        assert_eq!(s.profile, "default");
        assert_eq!(s.default["lsp:ruff"].enabled, Some(false));
        assert_eq!(s.default["lsp:ruff:F401"].severity, Some(InspectionLevel::WeakWarning));
        assert!(s.project.is_empty());
        assert!(s.ide_profiles.is_empty());
        let s: InspectionSettings = serde_json::from_str(
            r#"{"profile":"ide:strict","ideProfiles":{"strict":{"name":"Strict","description":"Team rules","overrides":{"lsp:ruff":{"severity":"error"}}}}}"#,
        )
        .unwrap();
        assert_eq!(s.ide_profiles["strict"].name, "Strict");
        assert_eq!(s.ide_profiles["strict"].description, "Team rules");
        assert_eq!(s.ide_profiles["strict"].overrides["lsp:ruff"].severity, Some(InspectionLevel::Error));
        assert!(serde_json::from_str::<InspectionSettings>(r#"{"default":{"x":{"severity":"loud"}}}"#).is_err());
        let s: InspectionSettings =
            serde_json::from_str(r#"{"default":{"builtin:spelling":{"options":{"processCode":false}}}}"#).unwrap();
        assert!(!s.default["builtin:spelling"].options.as_ref().unwrap()["processCode"]);
        let back: InspectionSettings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
    }

    #[test]
    fn active_profile_falls_back_to_default() {
        let off = |id: &str| {
            BTreeMap::from([(id.to_owned(), InspectionOverride { enabled: Some(false), ..Default::default() })])
        };
        let mut s = InspectionSettings { default: off("a"), project: off("b"), ..Default::default() };
        s.ide_profiles.insert(
            "strict".into(),
            CustomInspectionProfile { name: "Strict".into(), overrides: off("c"), ..Default::default() },
        );
        assert!(s.active().contains_key("a"));
        s.profile = "project".into();
        assert!(s.active().contains_key("b"));
        s.profile = "ide:strict".into();
        assert!(s.active().contains_key("c"));
        s.profile = "project:gone".into();
        assert!(s.active().contains_key("a"));
    }

    #[test]
    fn metadata_only_profile_edits_keep_server_settings() {
        let off = |id: &str| {
            BTreeMap::from([(id.to_owned(), InspectionOverride { enabled: Some(false), ..Default::default() })])
        };
        let mut s = InspectionSettings { default: off("a"), project: off("b"), ..Default::default() };
        s.ide_profiles.insert(
            "strict".into(),
            CustomInspectionProfile { name: "Strict".into(), overrides: off("c"), ..Default::default() },
        );
        s.project_profiles.insert(
            "team".into(),
            CustomInspectionProfile { name: "Team".into(), overrides: off("d"), ..Default::default() },
        );

        let mut metadata = s.clone();
        metadata.default_description = "Default rules".into();
        metadata.project_description = "Project rules".into();
        metadata.ide_profiles.get_mut("strict").unwrap().name = "Strict rules".into();
        metadata.ide_profiles.get_mut("strict").unwrap().description = "Team rules".into();
        metadata.project_profiles.get_mut("team").unwrap().description = "Shared".into();
        assert!(s.same_server_settings(&metadata));

        let mut ide_override = metadata.clone();
        ide_override.ide_profiles.get_mut("strict").unwrap().overrides = off("e");
        assert!(!metadata.same_server_settings(&ide_override));

        let mut project_override = metadata.clone();
        project_override.project_profiles.get_mut("team").unwrap().overrides = off("e");
        assert!(!metadata.same_server_settings(&project_override));

        let mut selected = metadata.clone();
        selected.profile = "ide:strict".into();
        assert!(!metadata.same_server_settings(&selected));

        let mut default_override = metadata.clone();
        default_override.default = off("e");
        assert!(!metadata.same_server_settings(&default_override));
    }
}
