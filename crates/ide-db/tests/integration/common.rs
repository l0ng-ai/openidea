//! What the tests of several databases compare.

use ide_db::{ColumnInfo, DbColumnGeneration, ServerObjectGroup, TableDetails, TableElements};

/// Each key, index, check and trigger as a line of text.
pub fn element_lines(tables: &[TableElements]) -> Vec<String> {
    let mut lines = Vec::new();
    for t in tables {
        let on = &t.table;
        if !t.primary_key.is_empty() {
            lines.push(format!("{on} key ({})", t.primary_key.join(", ")));
        }
        for i in &t.indexes {
            lines.push(format!("{on} index {} ({}) unique {} {:?}", i.name, i.columns.join(", "), i.unique, i.key));
        }
        for k in &t.foreign_keys {
            let name = k.name.as_deref().unwrap_or("-");
            let (own, target) = (k.columns.join(", "), k.ref_columns.join(", "));
            lines.push(format!("{on} foreign key {name} ({own}) to {} ({target}) {:?}", k.ref_table, k.on_delete));
        }
        lines.extend(t.checks.iter().map(|c| format!("{on} check {} {}", c.name, c.expression)));
        lines.extend(t.triggers.iter().map(|g| format!("{on} trigger {} {} {}", g.name, g.timing, g.events)));
    }
    lines
}

/// The columns the database computes, then those it fills when no value is given.
pub fn computed_and_generated(details: &TableDetails) -> (Vec<&str>, Vec<&str>) {
    let named = |generation| {
        let columns = details.columns.iter().filter(|c| c.generation == Some(generation));
        columns.map(|c| c.name.as_str()).collect()
    };
    (named(DbColumnGeneration::Computed), named(DbColumnGeneration::Generated))
}

/// Each column the database fills, with what it takes to write it again (`total Stored price * 3`).
pub fn filled_columns(details: &TableDetails) -> Vec<String> {
    let filled = |c: &ColumnInfo| {
        let again = c.generation_expression.as_deref().or(c.identity_seed.as_deref()).unwrap_or_default();
        Some(format!("{} {:?} {again}", c.name, c.generation_kind?).trim_end().to_owned())
    };
    details.columns.iter().filter_map(filled).collect()
}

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
