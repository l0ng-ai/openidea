//! What the tests of several databases compare.

use ide_db::ServerObjectGroup;

/// The kinds of `groups`, in order.
pub fn kinds(groups: &[ServerObjectGroup]) -> String {
    groups.iter().map(|g| format!("{:?}", g.kind)).collect::<Vec<_>>().join(" ")
}

/// The names of `kind`, each followed by its detail in brackets when it has one.
pub fn objects(groups: &[ServerObjectGroup], kind: ide_db::DbServerObjectKind) -> Vec<String> {
    let group = groups.iter().find(|g| g.kind == kind).unwrap_or_else(|| panic!("no {kind:?}"));
    let line = |o: &ide_db::ServerObject| match &o.detail {
        Some(detail) => format!("{} [{detail}]", o.name),
        None => o.name.clone(),
    };
    group.objects.iter().map(line).collect()
}
