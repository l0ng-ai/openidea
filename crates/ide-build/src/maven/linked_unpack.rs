use super::{Element, RawDep, read_dep};

/// Read explicit unpack inputs during the existing POM pass. Merely declaring a
/// plugin or configuring another goal must not schedule a reactor build.
pub(super) fn inputs(plugin: &Element) -> Vec<RawDep> {
    if plugin.text_of("artifactId").as_deref() != Some("maven-dependency-plugin")
        || plugin.text_of("groupId").is_some_and(|g| g != "org.apache.maven.plugins")
    {
        return Vec::new();
    }
    let defaults = plugin.child("configuration");
    let mut inputs = Vec::new();
    for execution in plugin.list("executions", "execution") {
        if !execution.list("goals", "goal").iter().any(|g| g.text.trim() == "unpack")
            || execution.text_of("phase").as_deref() == Some("none")
        {
            continue;
        }
        let config = execution.child("configuration");
        let setting = |name: &str| config.and_then(|c| c.child(name)).or_else(|| defaults.and_then(|c| c.child(name)));
        if setting("skip").is_some_and(|s| s.text.trim().eq_ignore_ascii_case("true")) {
            continue;
        }
        if let Some(items) = setting("artifactItems") {
            inputs.extend(items.children_named("artifactItem").filter_map(read_dep));
        }
    }
    inputs
}
