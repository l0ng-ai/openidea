//! Whether the plugins of an index fit together: checks `openidea-plugin index` can make
//! because it sees every package, where `check` sees one.

use crate::package::IndexDependency;
use crate::plugin_api::ExportDecl;
use crate::resolve::{Dependency, Graph, components, ring_of};
use semver::Version;
use std::collections::{BTreeMap, BTreeSet};

/// A version of a plugin the index lists.
#[derive(Clone, Debug)]
pub struct Listed {
    pub id: String,
    pub version: Version,
    pub depends: Vec<Dependency>,
    /// `None` when its package isn't at hand: an index lists neither what a plugin
    /// exposes nor the APIs it calls.
    pub exports: Option<Vec<ExportDecl>>,
}

impl Listed {
    /// A version known from the index only.
    pub fn from_index(id: &str, version: Version, depends: &[IndexDependency]) -> Self {
        let depends = depends.iter().map(|d| Dependency {
            id: d.id.clone(),
            version: d.version.clone(),
            optional: d.optional,
            apis: BTreeMap::new(),
        });
        Self { id: id.to_owned(), version, depends: depends.collect(), exports: None }
    }

    fn label(&self) -> String {
        format!("{} {}", self.id, self.version)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IndexReport {
    /// The index should not be written.
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

/// Checks the newest version of each plugin, with the newest version it accepts of each plugin
/// it depends on: what installing it brings. Findings that involve no package at hand are left
/// out: they are not the caller's to fix. A dependency that isn't listed is not reported, since
/// another index may be merged with this one.
pub fn check_index(listed: &[Listed]) -> IndexReport {
    let mut versions: BTreeMap<&str, Vec<&Listed>> = BTreeMap::new();
    for l in listed {
        versions.entry(&l.id).or_default().push(l);
    }
    for of_plugin in versions.values_mut() {
        of_plugin.sort_by(|a, b| b.version.cmp(&a.version));
    }
    let mut report = IndexReport::default();
    check_cycles(&versions, &mut report);
    for caller in versions.values().map(|v| v[0]) {
        for dep in &caller.depends {
            check_dependency(caller, dep, versions.get(dep.id.as_str()).map_or(&[], Vec::as_slice), &mut report);
        }
    }
    report
}

/// The version of `dep` that installs, among `versions` (newest first).
fn accepted<'a>(dep: &Dependency, versions: &[&'a Listed]) -> Option<&'a Listed> {
    versions.iter().copied().find(|l| dep.accepts(&l.version.to_string()))
}

fn check_dependency(caller: &Listed, dep: &Dependency, versions: &[&Listed], report: &mut IndexReport) {
    let Some(newest) = versions.first() else { return };
    let Some(target) = accepted(dep, versions) else {
        if caller.exports.is_some() || newest.exports.is_some() {
            let needs = if dep.optional { "optionally uses" } else { "requires" };
            report.warnings.push(format!(
                "{} {needs} {}, but the newest version listed is {}",
                caller.label(),
                dep.describe(),
                newest.version
            ));
        }
        return;
    };
    let Some(exports) = &target.exports else { return };
    for (api, wanted) in &dep.apis {
        let found = exports.iter().find(|e| e.id == *api);
        if found.is_some_and(|e| e.satisfies(wanted)) {
            continue;
        }
        let problem = format!(
            "{} calls {api} {wanted}, but {} {}",
            caller.label(),
            target.label(),
            found.map_or("doesn't expose it".to_owned(), |e| format!("exposes version {}", e.version))
        );
        // A new major version may drop an API: a plugin that accepts any version can't hold it back.
        let dropped_by_major = versions.iter().any(|l| {
            l.version.major < target.version.major
                && dep.accepts(&l.version.to_string())
                && l.exports.iter().flatten().any(|e| e.id == *api && e.satisfies(wanted))
        });
        if dropped_by_major {
            report.warnings.push(problem);
        } else {
            report.errors.push(problem);
        }
    }
}

/// Plugins that require each other never start. A cycle an optional dependency closes does, but
/// its plugins get no access to each other's APIs.
fn check_cycles(versions: &BTreeMap<&str, Vec<&Listed>>, report: &mut IndexReport) {
    let mut nodes: BTreeMap<String, &Listed> = BTreeMap::new();
    let mut frontier: Vec<&Listed> = versions.values().map(|v| v[0]).collect();
    let target = |dep: &Dependency| versions.get(dep.id.as_str()).and_then(|v| accepted(dep, v));
    while let Some(l) = frontier.pop() {
        if nodes.insert(l.label(), l).is_none() {
            frontier.extend(l.depends.iter().filter_map(target));
        }
    }
    let labels: BTreeMap<(&str, &Version), &str> =
        nodes.iter().map(|(label, l)| ((l.id.as_str(), &l.version), label.as_str())).collect();
    let graph = |keep: &dyn Fn(&Dependency) -> bool| -> Graph<'_> {
        let edges = |l: &Listed| {
            let kept = l.depends.iter().filter(|d| keep(d)).filter_map(target);
            kept.map(|t| labels[&(t.id.as_str(), &t.version)]).collect()
        };
        nodes.iter().map(|(label, l)| (label.as_str(), edges(l))).collect()
    };
    let at_hand = |ring: &[String]| ring.iter().any(|label| nodes[label].exports.is_some());

    let required = graph(&|d| !d.optional);
    let mut blocked: BTreeSet<&str> = BTreeSet::new();
    for component in components(&required) {
        if component.len() > 1 || required[component[0]].contains(&component[0]) {
            let ring = ring_of(&component, &required);
            if at_hand(&ring) {
                report.errors.push(format!("plugins that require each other can't start: {}", ring.join(" → ")));
            }
            blocked.extend(component);
        }
    }

    let all = graph(&|_| true);
    for component in components(&all) {
        let calls = |label: &&str| {
            let to_member = |d: &Dependency| {
                !d.apis.is_empty()
                    && target(d).is_some_and(|t| component.contains(&labels[&(t.id.as_str(), &t.version)]))
            };
            !blocked.contains(label) && nodes[*label].depends.iter().any(to_member)
        };
        if component.iter().any(calls) {
            let ring = ring_of(&component, &all);
            report
                .warnings
                .push(format!("plugins that depend on each other can't call each other's APIs: {}", ring.join(" → ")));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `acme.base ^1.0?` with the APIs it calls: `acme.base ^1.0? things=^1.0`.
    fn dep(spec: &str) -> Dependency {
        let mut words: Vec<&str> = spec.split(' ').collect();
        let apis = words.iter().position(|w| w.contains('=')).map_or(Vec::new(), |at| words.split_off(at));
        let head = words.join(" ");
        let (head, optional) = head.strip_suffix('?').map_or((head.as_str(), false), |h| (h, true));
        let (id, version) = head.split_once(' ').map_or((head, None), |(id, v)| (id, Some(v.to_owned())));
        let api = |a: &str| a.split_once('=').map(|(name, v)| (format!("{id}.{name}"), v.to_owned()));
        Dependency { id: id.into(), version, optional, apis: apis.into_iter().filter_map(api).collect() }
    }

    fn plugin(id: &str, version: &str, depends: &[&str], exports: &[(&str, &str)]) -> Listed {
        let export = |(name, version): &(&str, &str)| ExportDecl {
            id: format!("{id}.{name}"),
            version: (*version).into(),
            description: "d".into(),
            methods: vec!["list".into()],
            uses: Vec::new(),
            declared_risk: None,
        };
        Listed {
            id: id.into(),
            version: Version::parse(version).unwrap(),
            depends: depends.iter().map(|d| dep(d)).collect(),
            exports: Some(exports.iter().map(export).collect()),
        }
    }

    fn errors(listed: &[Listed]) -> Vec<String> {
        let report = check_index(listed);
        assert_eq!(report.warnings, [""; 0]);
        report.errors
    }

    fn warnings(listed: &[Listed]) -> Vec<String> {
        let report = check_index(listed);
        assert_eq!(report.errors, [""; 0]);
        report.warnings
    }

    #[test]
    fn plugins_that_fit_together_pass() {
        let listed = [
            plugin("a", "1.0.0", &["b ^1.0 things=^1.0", "elsewhere.c ^1.0 x=^1.0"], &[]),
            plugin("b", "1.2.0", &[], &[("things", "1.1")]),
        ];
        assert_eq!(check_index(&listed), IndexReport::default());
    }

    #[test]
    fn a_required_cycle_is_an_error_and_names_the_versions() {
        let listed = [
            plugin("a", "1.0.0", &["b"], &[]),
            plugin("b", "2.0.0", &["c"], &[]),
            plugin("c", "1.0.0", &["a"], &[]),
            plugin("d", "1.0.0", &["a"], &[]),
        ];
        assert_eq!(
            errors(&listed),
            ["plugins that require each other can't start: a 1.0.0 → b 2.0.0 → c 1.0.0 → a 1.0.0"]
        );
        assert_eq!(errors(&[plugin("a", "1.0.0", &["a"], &[])]).len(), 1);
    }

    #[test]
    fn a_superseded_version_does_not_close_a_cycle() {
        let listed =
            [plugin("a", "1.0.0", &["b"], &[]), plugin("a", "1.1.0", &[], &[]), plugin("b", "1.0.0", &["a"], &[])];
        assert_eq!(check_index(&listed), IndexReport::default());
        // Unless it is the one a newest version accepts.
        let listed =
            [plugin("a", "1.0.0", &["b ^1.0"], &[]), plugin("b", "1.0.0", &["a"], &[]), plugin("b", "2.0.0", &[], &[])];
        assert_eq!(errors(&listed).len(), 1);
    }

    #[test]
    fn an_optional_cycle_only_matters_to_api_calls() {
        let quiet = [plugin("a", "1.0.0", &["b"], &[]), plugin("b", "1.0.0", &["a?"], &[])];
        assert_eq!(check_index(&quiet), IndexReport::default());
        let calls =
            [plugin("a", "1.0.0", &["b things=^1.0"], &[]), plugin("b", "1.0.0", &["a?"], &[("things", "1.0")])];
        assert_eq!(
            warnings(&calls),
            ["plugins that depend on each other can't call each other's APIs: a 1.0.0 → b 1.0.0 → a 1.0.0"]
        );
    }

    #[test]
    fn calling_an_api_the_accepted_version_lacks_is_an_error() {
        let caller = plugin("a", "1.0.0", &["b ^1.0? things=^1.0"], &[]);
        assert_eq!(
            errors(&[caller.clone(), plugin("b", "1.0.0", &[], &[])]),
            ["a 1.0.0 calls b.things ^1.0, but b 1.0.0 doesn't expose it"]
        );
        // A minor version that drops or breaks it is refused, even with the earlier one listed.
        let with = |exports: &[(&str, &str)]| {
            errors(&[
                caller.clone(),
                plugin("b", "1.0.0", &[], &[("things", "1.0")]),
                plugin("b", "1.1.0", &[], exports),
            ])
        };
        assert_eq!(with(&[]), ["a 1.0.0 calls b.things ^1.0, but b 1.1.0 doesn't expose it"]);
        assert_eq!(with(&[("things", "2.0")]), ["a 1.0.0 calls b.things ^1.0, but b 1.1.0 exposes version 2.0"]);
    }

    #[test]
    fn a_new_major_version_may_leave_callers_behind() {
        let old = plugin("b", "1.0.0", &[], &[("things", "1.0")]);
        let new = plugin("b", "2.0.0", &[], &[]);
        let any = plugin("a", "1.0.0", &["b things=^1.0"], &[]);
        assert_eq!(
            warnings(&[any, old.clone(), new.clone()]),
            ["a 1.0.0 calls b.things ^1.0, but b 2.0.0 doesn't expose it"]
        );
        let bound = plugin("a", "1.0.0", &["b ^1.0 things=^1.0"], &[]);
        assert_eq!(check_index(&[bound.clone(), old, new.clone()]), IndexReport::default());
        assert_eq!(warnings(&[bound, new]), ["a 1.0.0 requires b ^1.0, but the newest version listed is 2.0.0"]);
    }

    #[test]
    fn what_only_the_index_knows_is_not_blamed() {
        let known = |id: &str, on: &str| {
            let depends = [IndexDependency::from(&dep(on))];
            Listed::from_index(id, Version::new(1, 0, 0), &depends)
        };
        assert_eq!(check_index(&[known("a", "b"), known("b", "a ^2.0")]), IndexReport::default());
        assert_eq!(check_index(&[known("a", "b"), known("b", "a")]), IndexReport::default());
        // What `b` exposes is unknown; a cycle a package at hand is part of is an error.
        let caller = plugin("c", "1.0.0", &["b things=^1.0"], &[]);
        assert_eq!(check_index(&[caller, known("b", "z")]), IndexReport::default());
        assert_eq!(errors(&[plugin("a", "1.0.0", &["b"], &[]), known("b", "a")]).len(), 1);
    }
}
