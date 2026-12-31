//! What installs along with a marketplace plugin: the plugins it requires,
//! directly or not, that are missing or too old, each in a version every
//! requirement accepts. Resolved from the index, before anything is downloaded.

use crate::package::{Index, IndexDependency, IndexEntry};
use crate::resolve::{Blocked, Dependency, Node, plan};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::borrow::Cow;
use std::collections::BTreeMap;

/// Bounds the search: whoever wrote the index chose what depends on what.
const MAX_STEPS: usize = 1000;
const MAX_PLUGINS: usize = 64;

/// A plugin already on this machine.
#[derive(Clone, Debug)]
pub struct Installed {
    pub id: String,
    pub name: String,
    pub version: String,
    pub depends: Vec<IndexDependency>,
    pub enabled: bool,
    /// The marketplace may update it (not a development plugin).
    pub replaceable: bool,
}

/// One plugin to install.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InstallItem {
    pub id: String,
    pub name: String,
    pub version: String,
    /// The installed version it replaces.
    pub replaces: Option<String>,
}

/// A requirement and the plugin that has it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginRequirement {
    /// Name of the plugin that requires it.
    pub by: String,
    /// `acme.base ^1.0`.
    pub requirement: String,
}

/// Why a plugin's dependencies can't be installed with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum InstallProblem {
    /// Not in the marketplace.
    Missing { need: PluginRequirement },
    /// Neither installed nor in the marketplace in an accepted version.
    #[serde(rename_all = "camelCase")]
    Version { need: PluginRequirement, found: String, installed: bool },
    /// The accepted versions need a newer plugin API than this IDE's.
    Engine { need: PluginRequirement, version: String },
    /// Two plugins accept no common version of a third.
    Conflict { id: String, needs: Vec<PluginRequirement> },
    /// `a → b → a`.
    Cycle { ring: Vec<String> },
    /// More plugins than an install brings along.
    TooMany,
}

/// The plugins to install, every one after those it depends on.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InstallSet {
    /// Empty when there is a `problem`.
    pub plugins: Vec<InstallItem>,
    /// The plugin's own optional dependencies that are not installed and could be.
    pub optional: Vec<InstallItem>,
    pub problem: Option<InstallProblem>,
}

#[derive(Clone)]
struct Need {
    id: String,
    version: Option<String>,
    by: String,
}

impl Need {
    fn new(dep: &IndexDependency, by: &str) -> Self {
        Self { id: dep.id.clone(), version: dep.version.clone(), by: by.to_owned() }
    }

    fn accepts(&self, version: &str) -> bool {
        accepts(self.version.as_deref(), version)
    }

    fn describe(&self) -> PluginRequirement {
        let requirement = match &self.version {
            Some(v) => format!("{} {v}", self.id),
            None => self.id.clone(),
        };
        PluginRequirement { by: self.by.clone(), requirement }
    }
}

fn accepts(requirement: Option<&str>, version: &str) -> bool {
    let Some(requirement) = requirement else { return true };
    VersionReq::parse(requirement).ok().zip(Version::parse(version).ok()).is_some_and(|(req, v)| req.matches(&v))
}

/// The version chosen of a plugin: one to install, or the installed one.
struct Pick<'a> {
    name: &'a str,
    version: &'a str,
    depends: &'a [IndexDependency],
    entry: Option<&'a IndexEntry>,
    need: Option<Need>,
}

type Picks<'a> = BTreeMap<Cow<'a, str>, Pick<'a>>;

struct Search<'a> {
    index: &'a Index,
    installed: &'a [Installed],
    root: &'a IndexEntry,
    steps: usize,
    /// The first obstacle: the one met with the newest versions.
    problem: Option<InstallProblem>,
}

/// What installing `root` brings along. `with` lists the optional dependencies
/// of `root` the user wants too.
pub fn resolve(index: &Index, installed: &[Installed], root: &IndexEntry, with: &[String]) -> InstallSet {
    let run = |with: &[&str]| -> Result<Vec<InstallItem>, InstallProblem> {
        let mut search = Search { index, installed, root, steps: 0, problem: None };
        search.run(with).ok_or_else(|| search.problem.unwrap_or(InstallProblem::TooMany))
    };
    let wanted: Vec<&str> = with.iter().map(String::as_str).collect();
    let plugins = match run(&wanted) {
        Ok(plugins) => plugins,
        Err(problem) => return InstallSet { problem: Some(problem), ..InstallSet::default() },
    };
    let mut optional = Vec::new();
    // An update doesn't ask again about what the user already does without.
    if !installed.iter().any(|p| p.id == root.id) {
        for dep in root.depends.iter().filter(|d| d.optional && !installed.iter().any(|p| p.id == d.id)) {
            let item = |set: &[InstallItem]| set.iter().find(|p| p.id == dep.id).cloned();
            let offered = if wanted.contains(&dep.id.as_str()) {
                item(&plugins)
            } else if item(&plugins).is_some() {
                None // Required by another plugin of the set.
            } else {
                let more: Vec<&str> = wanted.iter().copied().chain([dep.id.as_str()]).collect();
                run(&more).ok().and_then(|set| item(&set))
            };
            optional.extend(offered);
        }
    }
    InstallSet { plugins, optional, problem: None }
}

impl<'a> Search<'a> {
    fn run(&mut self, with: &[&str]) -> Option<Vec<InstallItem>> {
        let root = self.root;
        let needs = root
            .depends
            .iter()
            .filter(|d| !d.optional || with.contains(&d.id.as_str()))
            .map(|d| Need::new(d, &root.name))
            .collect();
        let pick =
            Pick { name: &root.name, version: &root.version, depends: &root.depends, entry: Some(root), need: None };
        let mut picks = Picks::from([(Cow::Borrowed(root.id.as_str()), pick)]);
        self.solve(&mut picks, needs)
    }

    fn fail(&mut self, problem: InstallProblem) {
        self.problem.get_or_insert(problem);
    }

    /// Settles `needs` one at a time, newest versions first, going back to an
    /// older version when a later need doesn't fit.
    fn solve(&mut self, picks: &mut Picks<'a>, mut needs: Vec<Need>) -> Option<Vec<InstallItem>> {
        self.steps += 1;
        if self.steps > MAX_STEPS || picks.len() > MAX_PLUGINS {
            self.fail(InstallProblem::TooMany);
            return None;
        }
        let Some(need) = needs.pop() else { return self.finish(picks) };
        if let Some(pick) = picks.get(need.id.as_str()) {
            if need.accepts(pick.version) {
                return self.solve(picks, needs);
            }
            let problem = match &pick.need {
                Some(first) => {
                    InstallProblem::Conflict { id: need.id.clone(), needs: vec![first.describe(), need.describe()] }
                }
                None => {
                    InstallProblem::Version { need: need.describe(), found: pick.version.to_owned(), installed: false }
                }
            };
            self.fail(problem);
            return None;
        }
        let candidates = self.candidates(&need);
        if candidates.is_empty() {
            let problem = self.unavailable(&need);
            self.fail(problem);
        }
        for pick in candidates {
            let mut needs = needs.clone();
            needs.extend(pick.depends.iter().filter(|d| !d.optional).map(|d| Need::new(d, pick.name)));
            picks.insert(Cow::Owned(need.id.clone()), pick);
            if let Some(set) = self.solve(picks, needs) {
                return Some(set);
            }
            picks.remove(need.id.as_str());
        }
        None
    }

    /// The installed version if it will do, then newer ones from the marketplace.
    fn candidates(&self, need: &Need) -> Vec<Pick<'a>> {
        let installed = self.installed.iter().find(|p| p.id == need.id);
        let current = installed.filter(|p| need.accepts(&p.version)).map(|p| Pick {
            name: &p.name,
            version: &p.version,
            depends: &p.depends,
            entry: None,
            need: Some(need.clone()),
        });
        let newer = |e: &IndexEntry| match installed {
            Some(p) => p.replaceable && e.semver() > Version::parse(&p.version).ok(),
            None => true,
        };
        let mut listed: Vec<&IndexEntry> =
            self.listed(&need.id).filter(|e| e.compatible() && need.accepts(&e.version) && newer(e)).collect();
        listed.sort_by_key(|e| std::cmp::Reverse(e.semver()));
        let listed = listed.into_iter().map(|e| Pick {
            name: &e.name,
            version: &e.version,
            depends: &e.depends,
            entry: Some(e),
            need: Some(need.clone()),
        });
        current.into_iter().chain(listed).collect()
    }

    fn listed(&self, id: &str) -> impl Iterator<Item = &'a IndexEntry> + use<'a> {
        let (index, id) = (self.index, id.to_owned());
        index.plugins.iter().filter(move |e| e.id == id && index.revocation(&id, &e.version).is_none())
    }

    fn unavailable(&self, need: &Need) -> InstallProblem {
        let installed = self.installed.iter().find(|p| p.id == need.id);
        if installed.is_none_or(|p| p.replaceable)
            && let Some(e) =
                self.listed(&need.id).filter(|e| !e.compatible() && need.accepts(&e.version)).max_by_key(|e| e.semver())
        {
            return InstallProblem::Engine { need: need.describe(), version: e.version.clone() };
        }
        if let Some(p) = installed {
            return InstallProblem::Version { need: need.describe(), found: p.version.clone(), installed: true };
        }
        match self.listed(&need.id).max_by_key(|e| e.semver()) {
            Some(e) => InstallProblem::Version { need: need.describe(), found: e.version.clone(), installed: false },
            None => InstallProblem::Missing { need: need.describe() },
        }
    }

    /// Checks a complete choice: no cycle, and no installed plugin left without
    /// a version it accepts. Returns it in the order to install.
    fn finish(&mut self, picks: &Picks<'a>) -> Option<Vec<InstallItem>> {
        for other in self.installed.iter().filter(|p| p.enabled) {
            if picks.get(other.id.as_str()).is_some_and(|p| p.entry.is_some()) {
                continue;
            }
            for dep in other.depends.iter().filter(|d| !d.optional && d.id != self.root.id) {
                let Some(Pick { version, entry: Some(_), need: Some(need), .. }) = picks.get(dep.id.as_str()) else {
                    continue;
                };
                let had = self.installed.iter().find(|p| p.id == dep.id);
                let theirs = Need::new(dep, &other.name);
                if had.is_some_and(|p| theirs.accepts(&p.version)) && !theirs.accepts(version) {
                    let needs = vec![theirs.describe(), need.describe()];
                    self.fail(InstallProblem::Conflict { id: dep.id.clone(), needs });
                    return None;
                }
            }
        }
        let depends: BTreeMap<&str, Vec<Dependency>> = picks
            .iter()
            .map(|(id, pick)| {
                let deps = pick.depends.iter().map(|d| Dependency {
                    id: d.id.clone(),
                    version: None,
                    optional: d.optional,
                    apis: BTreeMap::new(),
                });
                (id.as_ref(), deps.collect())
            })
            .collect();
        let nodes: Vec<Node<'_>> = picks
            .iter()
            .map(|(id, pick)| Node { id, version: pick.version, depends: &depends[id.as_ref()], enabled: true })
            .collect();
        let plan = plan(&nodes);
        if let Some(ring) = plan.blocked.values().find_map(|b| match b {
            Blocked::Cycle { ring } => Some(ring.clone()),
            _ => None,
        }) {
            self.fail(InstallProblem::Cycle { ring });
            return None;
        }
        let item = |id: &String| {
            let entry = picks[id.as_str()].entry?;
            let replaces = self.installed.iter().find(|p| p.id == *id).map(|p| p.version.clone());
            Some(InstallItem { id: id.clone(), name: entry.name.clone(), version: entry.version.clone(), replaces })
        };
        Some(plan.order.iter().filter_map(item).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::package::{INDEX_FORMAT, Revocation};

    fn dep(spec: &str) -> IndexDependency {
        let (spec, optional) = spec.strip_suffix('?').map_or((spec, false), |s| (s, true));
        let (id, version) = spec.split_once(' ').map_or((spec, None), |(id, v)| (id, Some(v.to_owned())));
        IndexDependency { id: id.into(), version, optional }
    }

    fn entry(id: &str, version: &str, depends: &[&str]) -> IndexEntry {
        let mut entry: IndexEntry = serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "version": version, "publisher": "t", "download": "d", "digest": "d", "engine": "^1.0",
        }))
        .unwrap();
        entry.depends = depends.iter().map(|d| dep(d)).collect();
        entry
    }

    fn installed(id: &str, version: &str, depends: &[&str]) -> Installed {
        Installed {
            id: id.into(),
            name: id.into(),
            version: version.into(),
            depends: depends.iter().map(|d| dep(d)).collect(),
            enabled: true,
            replaceable: true,
        }
    }

    fn index(plugins: Vec<IndexEntry>) -> Index {
        Index { format: INDEX_FORMAT, plugins, ..Index::default() }
    }

    /// Resolves the first entry of `plugins`.
    fn set(plugins: Vec<IndexEntry>, have: &[Installed], with: &[&str]) -> InstallSet {
        let index = index(plugins);
        let with: Vec<String> = with.iter().map(|w| (*w).to_owned()).collect();
        resolve(&index, have, &index.plugins[0], &with)
    }

    fn names(items: &[InstallItem]) -> Vec<String> {
        items.iter().map(|i| format!("{} {}", i.id, i.version)).collect()
    }

    fn need(by: &str, requirement: &str) -> PluginRequirement {
        PluginRequirement { by: by.into(), requirement: requirement.into() }
    }

    #[test]
    fn missing_requirements_come_along_dependencies_first() {
        let set = set(
            vec![
                entry("a.app", "1.0.0", &["m.mid ^1.0"]),
                entry("m.mid", "1.2.0", &["z.base"]),
                entry("z.base", "3.0.0", &[]),
            ],
            &[],
            &[],
        );
        assert_eq!(names(&set.plugins), ["z.base 3.0.0", "m.mid 1.2.0", "a.app 1.0.0"]);
        assert_eq!((set.optional.len(), set.problem), (0, None));
    }

    #[test]
    fn a_plugin_without_listed_dependencies_installs_alone() {
        assert_eq!(names(&set(vec![entry("a", "1.0.0", &[])], &[], &[]).plugins), ["a 1.0.0"]);
    }

    #[test]
    fn an_installed_version_that_will_do_stays_and_an_older_one_is_updated() {
        let market = || vec![entry("a", "1.0.0", &["b ^1.1"]), entry("b", "1.3.0", &[])];
        assert_eq!(names(&set(market(), &[installed("b", "1.1.0", &[])], &[]).plugins), ["a 1.0.0"]);
        let updated = set(market(), &[installed("b", "1.0.0", &[])], &[]);
        assert_eq!(names(&updated.plugins), ["b 1.3.0", "a 1.0.0"]);
        assert_eq!(updated.plugins[0].replaces.as_deref(), Some("1.0.0"));
    }

    #[test]
    fn what_an_installed_dependency_lacks_comes_along_too() {
        let market = vec![entry("a", "1.0.0", &["b"]), entry("c", "1.0.0", &[])];
        assert_eq!(names(&set(market, &[installed("b", "1.0.0", &["c"])], &[]).plugins), ["c 1.0.0", "a 1.0.0"]);
    }

    #[test]
    fn a_missing_plugin_or_version_is_named_with_who_needs_it() {
        let missing = set(vec![entry("a", "1.0.0", &["b"]), entry("b", "1.0.0", &["c ^2.0"])], &[], &[]);
        assert!(missing.plugins.is_empty());
        assert_eq!(missing.problem, Some(InstallProblem::Missing { need: need("b", "c ^2.0") }));

        let old = set(vec![entry("a", "1.0.0", &["b ^2.0"]), entry("b", "1.0.0", &[])], &[], &[]);
        let problem = InstallProblem::Version { need: need("a", "b ^2.0"), found: "1.0.0".into(), installed: false };
        assert_eq!(old.problem, Some(problem));

        // Installing never goes back to an older version.
        let newer =
            set(vec![entry("a", "1.0.0", &["b ^1.0"]), entry("b", "1.0.0", &[])], &[installed("b", "2.0.0", &[])], &[]);
        let problem = InstallProblem::Version { need: need("a", "b ^1.0"), found: "2.0.0".into(), installed: true };
        assert_eq!(newer.problem, Some(problem));
    }

    #[test]
    fn a_development_plugin_is_not_replaced() {
        let dev = Installed { replaceable: false, ..installed("b", "1.0.0", &[]) };
        let set = set(vec![entry("a", "1.0.0", &["b ^1.1"]), entry("b", "1.1.0", &[])], &[dev], &[]);
        let problem = InstallProblem::Version { need: need("a", "b ^1.1"), found: "1.0.0".into(), installed: true };
        assert_eq!(set.problem, Some(problem));
    }

    #[test]
    fn a_version_for_a_newer_ide_or_revoked_is_not_chosen() {
        let mut later = entry("b", "2.0.0", &[]);
        later.engine = "^99.0".into();
        let set1 = set(vec![entry("a", "1.0.0", &["b"]), later.clone(), entry("b", "1.0.0", &[])], &[], &[]);
        assert_eq!(names(&set1.plugins), ["b 1.0.0", "a 1.0.0"]);
        let set2 = set(vec![entry("a", "1.0.0", &["b ^2.0"]), later], &[], &[]);
        assert_eq!(set2.problem, Some(InstallProblem::Engine { need: need("a", "b ^2.0"), version: "2.0.0".into() }));

        let mut index = index(vec![entry("a", "1.0.0", &["b"]), entry("b", "1.0.0", &[])]);
        index.revoked.push(Revocation { id: "b".into(), versions: vec![], reason: "r".into() });
        let set3 = resolve(&index, &[], &index.plugins[0], &[]);
        assert_eq!(set3.problem, Some(InstallProblem::Missing { need: need("a", "b") }));
    }

    #[test]
    fn one_version_has_to_suit_every_plugin() {
        let market = |c1: &str| {
            vec![
                entry("a", "1.0.0", &["b", "c"]),
                entry("b", "1.0.0", &[c1]),
                entry("c", "1.0.0", &["d"]),
                entry("d", "2.0.0", &[]),
                entry("d", "1.0.0", &[]),
            ]
        };
        // `c` accepts any `d`, so the newest is tried first; `b` asks for the older one.
        assert_eq!(names(&set(market("d ^1.0"), &[], &[]).plugins), ["d 1.0.0", "b 1.0.0", "c 1.0.0", "a 1.0.0"]);

        let mut clash = market("d ^1.0");
        clash[2].depends = vec![dep("d ^2.0")];
        let problem =
            InstallProblem::Conflict { id: "d".into(), needs: vec![need("c", "d ^2.0"), need("b", "d ^1.0")] };
        assert_eq!(set(clash, &[], &[]).problem, Some(problem));
    }

    #[test]
    fn updating_a_dependency_may_not_break_another_installed_plugin() {
        let market = vec![entry("a", "1.0.0", &["b ^2.0"]), entry("b", "2.0.0", &[])];
        let have = [installed("b", "1.0.0", &[]), installed("other", "1.0.0", &["b ^1.0"])];
        let problem =
            InstallProblem::Conflict { id: "b".into(), needs: vec![need("other", "b ^1.0"), need("a", "b ^2.0")] };
        assert_eq!(set(market.clone(), &have, &[]).problem, Some(problem));

        let mut off = have.clone();
        off[1].enabled = false;
        assert_eq!(set(market, &off, &[]).problem, None);
    }

    #[test]
    fn a_cycle_is_named_unless_an_optional_link_closes_it() {
        let ring = set(vec![entry("a", "1.0.0", &["b"]), entry("b", "1.0.0", &["a"])], &[], &[]);
        assert_eq!(ring.problem, Some(InstallProblem::Cycle { ring: vec!["a".into(), "b".into(), "a".into()] }));
        let open = set(vec![entry("a", "1.0.0", &["b"]), entry("b", "1.0.0", &["a?"])], &[], &[]);
        assert_eq!((open.plugins.len(), open.problem), (2, None));
    }

    #[test]
    fn optional_dependencies_are_offered_and_come_when_asked_for() {
        let market =
            || vec![entry("a", "1.0.0", &["b?", "gone?"]), entry("b", "1.0.0", &["c"]), entry("c", "1.0.0", &[])];
        let offered = set(market(), &[], &[]);
        assert_eq!(
            (names(&offered.plugins), names(&offered.optional)),
            (vec!["a 1.0.0".into()], vec!["b 1.0.0".into()])
        );
        let taken = set(market(), &[], &["b"]);
        assert_eq!(names(&taken.plugins), ["c 1.0.0", "b 1.0.0", "a 1.0.0"]);
        assert_eq!(names(&taken.optional), ["b 1.0.0"], "still listed, to change one's mind");
        assert!(set(market(), &[installed("a", "0.9.0", &[])], &[]).optional.is_empty(), "not on every update");
    }

    #[test]
    fn a_huge_dependency_graph_is_given_up_on() {
        let chain = (0..5000).map(|i| entry(&format!("p{i}"), "1.0.0", &[&format!("p{}", i + 1)])).collect();
        assert_eq!(set(chain, &[], &[]).problem, Some(InstallProblem::TooMany));
    }
}
