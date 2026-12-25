//! Optional custom labels for matching file tabs (API 1.26).

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EditorTabPresentation {
    pub title: Option<String>,
    pub tooltip: Option<String>,
}

/// Register with `register_plugin!(MyPlugin, editor_tab_title)` and declare
/// `[[contributes.editorTabTitles]]` with file name patterns. The host caches
/// both results and misses until `Project::refresh_tab_titles` is called.
pub trait EditorTabTitleProvider {
    fn present_tab(&mut self, project: &str, path: &str) -> Option<EditorTabPresentation>;
}
