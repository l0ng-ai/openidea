//! Window grouping is independent of a window's project or workspace.
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Selects every open project window eligible to merge with `caller`.
/// `is_project` returns `true` for open local or remote project windows and `false` for
/// non-project windows (welcome screen, LightEdit).
pub fn merge_candidates(windows: &[String], caller: &str, is_project: impl Fn(&str) -> bool) -> Vec<String> {
    if !is_project(caller) {
        return Vec::new();
    }
    windows.iter().filter(|label| is_project(label)).cloned().collect()
}

/// Chooses the existing project window a new (or ungrouped) project window should join as a tab
/// when `general.openProjectIn == "tab"`: prefers `preferred`, else the first eligible
/// project window in `windows`, skipping `exclude` (when joining an already-existing window).
pub fn merge_anchor(
    windows: &[String],
    preferred: Option<&str>,
    exclude: Option<&str>,
    is_project: impl Fn(&str) -> bool,
) -> Option<String> {
    let eligible = |label: &str| exclude != Some(label) && is_project(label);
    if let Some(label) = preferred.filter(|label| eligible(label)) {
        return Some(label.to_owned());
    }
    windows.iter().find(|label| eligible(label)).cloned()
}

/// Restored groups to create from reopened window labels (`(members, selected)` per saved entry).
/// When `merge_all` is true (`general.openProjectIn == "tab"`), every restored project window
/// (and `caller`, when it opened a project outside the saved session) is combined into one group.
pub fn plan_restore(restored: &[(Vec<String>, Option<String>)], caller: &str, merge_all: bool) -> Vec<WindowGroup> {
    if !merge_all {
        return restored
            .iter()
            .filter(|(labels, _)| labels.len() > 1)
            .map(|(labels, selected)| {
                let selected =
                    selected.as_ref().filter(|s| labels.contains(s)).cloned().unwrap_or_else(|| labels[0].clone());
                WindowGroup { members: labels.clone(), selected }
            })
            .collect();
    }
    let mut members = Vec::new();
    let mut selected = None;
    for (labels, group_selected) in restored {
        if selected.is_none() && labels.iter().any(|l| l == caller) {
            selected = group_selected.as_ref().filter(|s| labels.contains(s)).cloned();
        }
        for label in labels {
            if !members.contains(label) {
                members.push(label.clone());
            }
        }
    }
    if !members.is_empty() && !members.iter().any(|l| l == caller) {
        members.insert(0, caller.to_owned());
        selected = Some(caller.to_owned());
    }
    if members.len() < 2 {
        return Vec::new();
    }
    let selected = selected
        .filter(|s| members.contains(s))
        .unwrap_or_else(|| if members.iter().any(|l| l == caller) { caller.to_owned() } else { members[0].clone() });
    vec![WindowGroup { members, selected }]
}

/// Platform adapters supply the system's tab preference and active project state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TabbingPreference {
    Always,
    InFullScreen,
    Manually,
}

pub fn should_group_new_project(
    preference: TabbingPreference,
    fullscreen: bool,
    active_project: bool,
    light_edit: bool,
) -> bool {
    active_project
        && !light_edit
        && match preference {
            TabbingPreference::Always => true,
            TabbingPreference::InFullScreen => fullscreen,
            TabbingPreference::Manually => false,
        }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowGroup {
    pub members: Vec<String>,
    pub selected: String,
}

#[derive(Debug, Default)]
pub struct WindowGroups {
    groups: Vec<WindowGroup>,
}

impl WindowGroups {
    pub fn group(&self, member: &str) -> Option<&WindowGroup> {
        self.groups.iter().find(|g| g.members.iter().any(|m| m == member))
    }

    pub fn in_same_group(&self, a: &str, b: &str) -> bool {
        self.group(a).is_some_and(|g| g.members.iter().any(|m| m == b))
    }

    pub fn groups(&self) -> &[WindowGroup] {
        &self.groups
    }

    pub fn merge(&mut self, members: Vec<String>, selected: &str) -> IdeResult<()> {
        let mut unique = Vec::new();
        for member in members {
            if !unique.contains(&member) {
                unique.push(member);
            }
        }
        if unique.len() < 2 || !unique.iter().any(|m| m == selected) {
            return Err(IdeError::invalid("Open at least two project windows to create a window group"));
        }
        for member in &unique {
            self.detach(member);
        }
        self.groups.push(WindowGroup { members: unique, selected: selected.to_owned() });
        Ok(())
    }

    /// Adds a window to the anchor's group without merging unrelated groups.
    pub fn join(&mut self, anchor: &str, member: &str) -> IdeResult<()> {
        let mut members = self.group(anchor).map(|g| g.members.clone()).unwrap_or_else(|| vec![anchor.to_owned()]);
        members.push(member.to_owned());
        self.merge(members, anchor)
    }

    pub fn select(&mut self, caller: &str, target: &str) -> IdeResult<WindowGroup> {
        let group = self
            .groups
            .iter_mut()
            .find(|g| g.members.iter().any(|m| m == caller))
            .ok_or_else(|| IdeError::not_found("This window is not grouped"))?;
        if !group.members.iter().any(|m| m == target) {
            return Err(IdeError::invalid("The window is not in this group"));
        }
        let before = group.clone();
        group.selected = target.to_owned();
        Ok(before)
    }

    /// The system showed `member`'s tab itself (the macOS Window menu): it becomes the selection.
    /// Whether the selection changed.
    pub fn shown(&mut self, member: &str) -> bool {
        let Some(group) = self.groups.iter_mut().find(|g| g.members.iter().any(|m| m == member)) else {
            return false;
        };
        if group.selected == member {
            return false;
        }
        group.selected = member.to_owned();
        true
    }

    /// The member `detach(member)` will make active: the selection, or the selected member's neighbour.
    pub fn successor(&self, member: &str) -> Option<String> {
        let group = self.group(member)?;
        if group.selected != member {
            return Some(group.selected.clone());
        }
        let index = group.members.iter().position(|m| m == member)?;
        let next = if index + 1 < group.members.len() { index + 1 } else { index.checked_sub(1)? };
        Some(group.members[next].clone())
    }

    /// Returns the remaining active member, including when the last pair dissolves.
    pub fn detach(&mut self, member: &str) -> Option<String> {
        let selected = self.successor(member)?;
        let i = self.groups.iter().position(|g| g.members.iter().any(|m| m == member))?;
        let group = &mut self.groups[i];
        group.members.retain(|m| m != member);
        group.selected = selected.clone();
        if group.members.len() < 2 {
            self.groups.remove(i);
        }
        Some(selected)
    }

    pub fn reorder(&mut self, caller: &str, members: Vec<String>) -> IdeResult<()> {
        let group = self
            .groups
            .iter_mut()
            .find(|g| g.members.iter().any(|m| m == caller))
            .ok_or_else(|| IdeError::not_found("This window is not grouped"))?;
        let mut expected = group.members.clone();
        let mut actual = members.clone();
        expected.sort();
        actual.sort();
        if expected != actual {
            return Err(IdeError::invalid("Reordering must preserve every window exactly once"));
        }
        group.members = members;
        Ok(())
    }

    /// Replaces `old` with `new` in place while preserving tab order and selection.
    pub fn replace_member(&mut self, old: &str, new: &str) -> bool {
        let Some(group) = self.groups.iter_mut().find(|g| g.members.iter().any(|m| m == old)) else {
            return false;
        };
        if old != new && group.members.iter().any(|m| m == new) {
            return false;
        }
        for member in &mut group.members {
            if member == old {
                *member = new.to_owned();
            }
        }
        if group.selected == old {
            group.selected = new.to_owned();
        }
        true
    }
}

/// One entry of the window session reopened at the next start (`window-groups.json`): a
/// window group, or a single project window (one project).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedWindows {
    pub projects: Vec<PathBuf>,
    /// Index into `projects` of the group's selected tab.
    pub selected: usize,
}

/// The project windows open now, to reopen at the next start: every group with its selected
/// tab, then each window outside a group, in the order of `windows`. `project_of` gives a
/// window's project (`None` for the welcome screen or LightEdit). `None` while a grouped
/// window has no project yet (a restored member still opening): keep the previous session.
pub fn session(
    groups: &[WindowGroup],
    windows: &[String],
    project_of: impl Fn(&str) -> Option<PathBuf>,
) -> Option<Vec<SavedWindows>> {
    let mut saved = Vec::new();
    for group in groups {
        let projects: Option<Vec<PathBuf>> = group.members.iter().map(|label| project_of(label)).collect();
        let selected = group.members.iter().position(|l| l == &group.selected).unwrap_or(0);
        saved.push(SavedWindows { projects: projects?, selected });
    }
    for label in windows {
        if groups.iter().any(|g| g.members.contains(label)) {
            continue;
        }
        if let Some(project) = project_of(label)
            && !saved.iter().any(|s| s.projects.contains(&project))
        {
            saved.push(SavedWindows { projects: vec![project], selected: 0 });
        }
    }
    Some(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn members(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| (*s).into()).collect()
    }

    #[test]
    fn a_tab_the_system_shows_becomes_the_selection() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "b", "c"]), "a").unwrap();
        assert!(groups.shown("c"));
        assert_eq!(groups.group("a").unwrap().selected, "c");
        assert!(!groups.shown("c"));
        assert!(!groups.shown("other"));
    }

    #[test]
    fn new_project_grouping_follows_system_preference_and_excludes_light_edit() {
        for preference in [TabbingPreference::Always, TabbingPreference::InFullScreen, TabbingPreference::Manually] {
            for fullscreen in [false, true] {
                for active_project in [false, true] {
                    for light_edit in [false, true] {
                        let expected = matches!(
                            (preference, fullscreen, active_project, light_edit),
                            (TabbingPreference::Always, _, true, false)
                                | (TabbingPreference::InFullScreen, true, true, false)
                        );
                        assert_eq!(
                            should_group_new_project(preference, fullscreen, active_project, light_edit),
                            expected,
                            "{preference:?}, fullscreen={fullscreen}, active={active_project}, light={light_edit}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn joining_new_windows_preserves_the_active_group_and_other_groups() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["other-a", "other-b"]), "other-b").unwrap();
        groups.join("a", "b").unwrap();
        assert_eq!(groups.group("a").unwrap().members, members(&["a", "b"]));
        let before = groups.select("a", "b").unwrap();
        assert_eq!(before.selected, "a");
        groups.join("b", "c").unwrap();
        let before = groups.select("b", "c").unwrap();
        assert_eq!(before.selected, "b");
        assert_eq!(groups.group("c").unwrap().members, members(&["a", "b", "c"]));
        assert_eq!(groups.group("c").unwrap().selected, "c");
        assert_eq!(groups.group("other-a").unwrap().members, members(&["other-a", "other-b"]));
        assert_eq!(groups.group("other-a").unwrap().selected, "other-b");
    }

    #[test]
    fn selecting_and_detaching_preserve_the_other_sessions() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "b", "c"]), "b").unwrap();
        assert!(groups.select("a", "unrelated").is_err());
        groups.select("a", "c").unwrap();
        assert_eq!(groups.detach("c"), Some("b".into()));
        assert_eq!(groups.group("a").unwrap().members, members(&["a", "b"]));
        assert_eq!(groups.detach("b"), Some("a".into()));
        assert!(groups.group("a").is_none());
    }

    #[test]
    fn the_successor_is_the_member_detach_selects() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "b", "c"]), "b").unwrap();
        assert_eq!(groups.successor("a"), Some("b".into()));
        assert_eq!(groups.successor("b"), Some("c".into()));
        groups.select("a", "c").unwrap();
        assert_eq!(groups.successor("c"), Some("b".into()));
        assert_eq!(groups.successor("unrelated"), None);
        assert_eq!(groups.detach("c"), Some("b".into()));
        assert_eq!(groups.group("a").unwrap().selected, "b");
    }

    #[test]
    fn merging_groups_and_reordering_keep_unique_members() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "b"]), "a").unwrap();
        groups.merge(members(&["c", "d"]), "c").unwrap();
        groups.merge(members(&["a", "b", "c", "d", "a"]), "a").unwrap();
        assert_eq!(groups.groups().len(), 1);
        assert!(groups.reorder("a", members(&["a", "a", "c", "d"])).is_err());
        groups.reorder("a", members(&["d", "c", "b", "a"])).unwrap();
        assert_eq!(groups.group("a").unwrap().members[0], "d");
    }

    #[test]
    fn the_session_keeps_groups_and_every_ungrouped_project_window() {
        let groups = vec![WindowGroup { members: members(&["project-1", "project-2"]), selected: "project-2".into() }];
        let windows = members(&["main", "project-1", "project-2", "project-3", "project-4"]);
        let project_of = |label: &str| match label {
            "main" => Some(PathBuf::from("/a")),
            "project-1" => Some(PathBuf::from("/b")),
            "project-2" => Some(PathBuf::from("/c")),
            "project-3" => Some(PathBuf::from("/d")),
            // The welcome screen or LightEdit.
            _ => None,
        };
        assert_eq!(
            session(&groups, &windows, project_of).unwrap(),
            [
                SavedWindows { projects: vec!["/b".into(), "/c".into()], selected: 1 },
                SavedWindows { projects: vec!["/a".into()], selected: 0 },
                SavedWindows { projects: vec!["/d".into()], selected: 0 },
            ]
        );
        // A grouped window still opening its project: keep the previous session.
        assert_eq!(session(&groups, &windows, |l| (l != "project-2").then(|| PathBuf::from(l))), None);
    }

    #[test]
    fn merge_candidates_includes_local_and_remote_project_windows() {
        let windows = members(&["local-1", "local-2", "ssh-a-1", "ssh-b-1", "welcome", "light"]);
        let is_project = |label: &str| matches!(label, "local-1" | "local-2" | "ssh-a-1" | "ssh-b-1");

        assert_eq!(
            merge_candidates(&windows, "local-1", is_project),
            members(&["local-1", "local-2", "ssh-a-1", "ssh-b-1"])
        );
        assert_eq!(
            merge_candidates(&windows, "ssh-a-1", is_project),
            members(&["local-1", "local-2", "ssh-a-1", "ssh-b-1"])
        );
        assert!(merge_candidates(&windows, "welcome", is_project).is_empty());
        assert!(merge_candidates(&windows, "light", is_project).is_empty());
    }

    #[test]
    fn merge_anchor_prefers_active_project_and_falls_back_to_any_other_project() {
        let windows = members(&["welcome", "main", "project-1", "light"]);
        let is_project = |label: &str| matches!(label, "main" | "project-1");

        assert_eq!(merge_anchor(&windows, Some("project-1"), None, is_project), Some("project-1".into()));
        assert_eq!(merge_anchor(&windows, Some("welcome"), None, is_project), Some("main".into()));
        assert_eq!(merge_anchor(&windows, Some("main"), Some("main"), is_project), Some("project-1".into()));
        assert_eq!(merge_anchor(&windows, Some("main"), Some("project-1"), is_project), Some("main".into()));
        assert_eq!(merge_anchor(&members(&["main"]), Some("main"), Some("main"), |l| l == "main"), None);
        assert_eq!(merge_anchor(&members(&["welcome", "light"]), Some("welcome"), None, |_| false), None);
    }

    #[test]
    fn in_same_group_tracks_membership() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "b"]), "a").unwrap();
        assert!(groups.in_same_group("a", "b"));
        assert!(!groups.in_same_group("a", "c"));
        assert!(!groups.in_same_group("c", "d"));
    }

    #[test]
    fn plan_restore_preserves_saved_windows_or_merges_all_when_open_in_tab() {
        // Cold start with three saved standalone windows (`main` + two others).
        let standalone = vec![
            (members(&["main"]), Some("main".into())),
            (members(&["project-1"]), Some("project-1".into())),
            (members(&["project-2"]), Some("project-2".into())),
        ];
        assert!(plan_restore(&standalone, "main", false).is_empty());
        assert_eq!(
            plan_restore(&standalone, "main", true),
            vec![WindowGroup { members: members(&["main", "project-1", "project-2"]), selected: "main".into() }]
        );

        // Cold start with two saved groups plus a standalone window keeps `main`'s saved selection.
        let mixed = vec![
            (members(&["main", "project-1"]), Some("project-1".into())),
            (members(&["project-2", "project-3"]), Some("project-3".into())),
            (members(&["project-4"]), Some("project-4".into())),
        ];
        assert_eq!(
            plan_restore(&mixed, "main", false),
            vec![
                WindowGroup { members: members(&["main", "project-1"]), selected: "project-1".into() },
                WindowGroup { members: members(&["project-2", "project-3"]), selected: "project-3".into() },
            ]
        );
        assert_eq!(
            plan_restore(&mixed, "main", true),
            vec![WindowGroup {
                members: members(&["main", "project-1", "project-2", "project-3", "project-4"]),
                selected: "project-1".into(),
            }]
        );

        // Cold start where `main` opened a project outside the saved session includes and selects `main`.
        let outside = vec![(members(&["project-1"]), Some("project-1".into()))];
        assert!(plan_restore(&outside, "main", false).is_empty());
        assert_eq!(
            plan_restore(&outside, "main", true),
            vec![WindowGroup { members: members(&["main", "project-1"]), selected: "main".into() }]
        );
    }

    #[test]
    fn replace_member_preserves_order_and_selection() {
        let mut groups = WindowGroups::default();
        groups.merge(members(&["a", "dormant-1", "c"]), "dormant-1").unwrap();

        assert!(groups.replace_member("dormant-1", "project-1"));
        assert!(!groups.replace_member("missing", "project-2"));
        assert!(!groups.replace_member("c", "a"));

        let group = groups.group("a").unwrap();
        assert_eq!(group.members, members(&["a", "project-1", "c"]));
        assert_eq!(group.selected, "project-1");

        let mut groups = WindowGroups::default();
        groups.merge(members(&["liveA", "dormantB", "dormantC"]), "liveA").unwrap();
        assert_eq!(groups.detach("liveA"), Some("dormantB".into()));
        let group = groups.group("dormantB").unwrap();
        assert_eq!(group.members, members(&["dormantB", "dormantC"]));
        assert_eq!(group.selected, "dormantB");

        assert!(groups.replace_member("dormantB", "liveB"));
        let group = groups.group("dormantC").unwrap();
        assert_eq!(group.members, members(&["liveB", "dormantC"]));
        assert_eq!(group.selected, "liveB");
    }
}
