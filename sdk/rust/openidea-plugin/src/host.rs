//! The IDE functions and handles a plugin may use. Gated ones need the
//! capability in `plugin.toml` (`[capabilities] required = [...]`) and the
//! user's grant; without it they return [`Error::Denied`].

use crate::types::*;

#[cfg(target_arch = "wasm32")]
mod imp {
    //! Calls through the `openidea:plugin@1.0.0` world.
    use super::{WebSocketBatch, WebSocketRequest};
    use crate::bindings::openidea::plugin as wit;
    use crate::types::*;

    pub type InvocationRef<'a> = &'a wit::invocation::Invocation;
    pub type ProjectRes = wit::workspace::Project;
    pub type EditorRes = wit::editor::TextEditor;
    pub type TaskRes = wit::tasks::Task;

    pub fn error(e: wit::types::Error) -> Error {
        use wit::types::Error as E;
        match e {
            E::Denied(c) => Error::Denied(c),
            E::Stale => Error::Stale,
            E::NotFound(m) => Error::NotFound(m),
            E::Invalid(m) => Error::Invalid(m),
            E::Cancelled => Error::Cancelled,
            E::Failed(m) => Error::Failed(m),
        }
    }

    fn range_in(r: wit::types::Range) -> Range {
        Range::new(Position::new(r.start.line, r.start.character), Position::new(r.end.line, r.end.character))
    }

    fn range_out(r: Range) -> wit::types::Range {
        wit::types::Range {
            start: wit::types::Position { line: r.start.line, character: r.start.character },
            end: wit::types::Position { line: r.end.line, character: r.end.character },
        }
    }

    pub fn log(level: LogLevel, message: &str) {
        use wit::types::LogLevel as L;
        let level = match level {
            LogLevel::Trace => L::Trace,
            LogLevel::Debug => L::Debug,
            LogLevel::Info => L::Info,
            LogLevel::Warn => L::Warn,
            LogLevel::Error => L::Error,
        };
        wit::log::log(level, message)
    }

    pub fn notify(level: NotificationLevel, title: &str, body: &str) {
        use wit::types::NotificationLevel as N;
        let level = match level {
            NotificationLevel::Info => N::Info,
            NotificationLevel::Warning => N::Warning,
            NotificationLevel::Error => N::Error,
        };
        wit::ui::show_notification(level, title, body)
    }

    pub fn notify_with_actions(
        level: NotificationLevel,
        title: &str,
        body: &str,
        actions: &[NotificationAction],
    ) -> Result<(), Error> {
        let level = match level {
            NotificationLevel::Info => wit::types::NotificationLevel::Info,
            NotificationLevel::Warning => wit::types::NotificationLevel::Warning,
            NotificationLevel::Error => wit::types::NotificationLevel::Error,
        };
        let actions: Vec<_> = actions
            .iter()
            .map(|a| wit::ui::NotificationAction {
                label: a.label.clone(),
                command: a.command.clone(),
                argument: a.argument.clone(),
            })
            .collect();
        wit::ui::notify(level, title, body, &actions).map_err(error)
    }

    pub fn notify_project(
        p: &ProjectRes,
        level: NotificationLevel,
        title: &str,
        body: &str,
        actions: &[NotificationAction],
    ) -> Result<(), Error> {
        let level = match level {
            NotificationLevel::Info => wit::types::NotificationLevel::Info,
            NotificationLevel::Warning => wit::types::NotificationLevel::Warning,
            NotificationLevel::Error => wit::types::NotificationLevel::Error,
        };
        let actions: Vec<_> = actions
            .iter()
            .map(|a| wit::ui::NotificationAction {
                label: a.label.clone(),
                command: a.command.clone(),
                argument: a.argument.clone(),
            })
            .collect();
        wit::ui::notify_project(p, level, title, body, &actions).map_err(error)
    }

    pub fn set_status_item(id: &str, item: &StatusItem) {
        let item = wit::ui::StatusItem {
            text: item.text.clone(),
            tooltip: item.tooltip.clone(),
            command: item.command.clone(),
        };
        wit::ui::set_status_item(id, &item)
    }

    pub fn set_window_status_item(id: &str, item: &StatusItem) -> Result<(), Error> {
        wit::ui::set_window_status_item(
            id,
            &wit::ui::StatusItem {
                text: item.text.clone(),
                tooltip: item.tooltip.clone(),
                command: item.command.clone(),
            },
        )
        .map_err(error)
    }
    pub fn remove_window_status_item(id: &str) -> Result<(), Error> {
        wit::ui::remove_window_status_item(id).map_err(error)
    }
    fn wit_status_item(item: &StatusItem) -> wit::ui::StatusItem {
        wit::ui::StatusItem { text: item.text.clone(), tooltip: item.tooltip.clone(), command: item.command.clone() }
    }
    fn wit_status_menu(menu: &[StatusMenuEntry]) -> Vec<wit::ui::StatusMenuEntry> {
        menu.iter()
            .map(|entry| match entry {
                StatusMenuEntry::Action { label, description, command, argument } => {
                    wit::ui::StatusMenuEntry::Action(wit::ui::StatusMenuAction {
                        label: label.clone(),
                        description: description.clone(),
                        command: command.clone(),
                        argument: argument.clone(),
                    })
                }
                StatusMenuEntry::Separator => wit::ui::StatusMenuEntry::Separator,
                StatusMenuEntry::Header(label) => wit::ui::StatusMenuEntry::Header(label.clone()),
            })
            .collect()
    }
    pub fn set_status_item_menu(id: &str, item: &StatusItem, menu: &[StatusMenuEntry]) -> Result<(), Error> {
        wit::ui::set_status_item_menu(id, &wit_status_item(item), &wit_status_menu(menu)).map_err(error)
    }
    pub fn set_window_status_item_menu(id: &str, item: &StatusItem, menu: &[StatusMenuEntry]) -> Result<(), Error> {
        wit::ui::set_window_status_item_menu(id, &wit_status_item(item), &wit_status_menu(menu)).map_err(error)
    }
    pub fn execute_command(id: &str, arg: Option<&str>) -> Result<Option<String>, Error> {
        wit::command_runner::execute(id, arg).map_err(error)
    }
    pub type ConnectionRes = wit::ipc::Connection;
    pub fn ipc_connect(name: &str) -> Result<ConnectionRes, Error> {
        wit::ipc::connect(name).map_err(error)
    }
    pub fn ipc_write(c: &ConnectionRes, bytes: &[u8]) -> Result<(), Error> {
        c.write(bytes).map_err(error)
    }
    pub fn ipc_read(c: &ConnectionRes, max: u32, timeout: u32) -> Result<Vec<u8>, Error> {
        c.read(max, timeout).map_err(error)
    }
    pub fn ipc_close(c: &ConnectionRes) -> Result<(), Error> {
        c.close().map_err(error)
    }

    pub fn remove_status_item(id: &str) {
        wit::ui::remove_status_item(id)
    }

    pub fn set_console_rules(rules: &[ConsoleRule]) -> Result<(), Error> {
        let rules: Vec<_> = rules
            .iter()
            .map(|r| wit::ui::ConsoleRule {
                pattern: r.pattern.clone(),
                ignore_case: r.ignore_case,
                foreground: r.foreground.clone(),
                background: r.background.clone(),
                styles: r.styles.clone(),
                whole_line: r.whole_line,
                enabled: r.enabled,
            })
            .collect();
        wit::ui::set_console_rules(&rules).map_err(error)
    }

    pub fn set_console_links(rules: &[ConsoleLinkRule]) -> Result<(), Error> {
        let rules: Vec<_> = rules
            .iter()
            .map(|r| wit::ui::ConsoleLinkRule {
                pattern: r.pattern.clone(),
                ignore_case: r.ignore_case,
                command: r.command.clone(),
                argument: r.argument.clone(),
                tooltip: r.tooltip.clone(),
                foreground: r.foreground.clone(),
                styles: r.styles.clone(),
                enabled: r.enabled,
            })
            .collect();
        wit::ui::set_console_links(&rules).map_err(error)
    }

    pub fn set_context(key: &str, value: ContextValue) -> Result<(), Error> {
        let value = match value {
            ContextValue::Flag(b) => wit::ui::ContextValue::Flag(b),
            ContextValue::Number(n) => wit::ui::ContextValue::Number(n),
            ContextValue::Text(t) => wit::ui::ContextValue::Text(t),
        };
        wit::ui::set_context(key, &value).map_err(error)
    }

    pub fn remove_context(key: &str) {
        wit::ui::remove_context(key)
    }

    pub fn copy_to_clipboard(text: &str) -> Result<(), Error> {
        wit::ui::copy_to_clipboard(text).map_err(error)
    }

    pub fn read_clipboard() -> Result<ClipboardContent, Error> {
        let content = wit::ui::read_clipboard().map_err(error)?;
        Ok(ClipboardContent { text: content.text, image: content.image })
    }

    pub fn open_url(url: &str) -> Result<(), Error> {
        wit::ui::open_url(url).map_err(error)
    }

    fn pick_items(items: &[PickItem]) -> Vec<wit::ui::PickItem> {
        items
            .iter()
            .map(|i| wit::ui::PickItem {
                key: i.key.clone(),
                label: i.label.clone(),
                description: i.description.clone(),
            })
            .collect()
    }

    pub fn pick(title: &str, items: &[PickItem]) -> Result<Option<String>, Error> {
        wit::ui::pick(title, &pick_items(items)).map_err(error)
    }

    pub fn pick_at(title: &str, path: &str, line: u32, items: &[PickItem]) -> Result<Option<String>, Error> {
        wit::ui::pick_at(title, path, line, &pick_items(items)).map_err(error)
    }

    pub fn pick_file(title: &str, dialog: &FileDialog) -> Result<Option<String>, Error> {
        let filters = dialog
            .filters
            .iter()
            .map(|f| wit::ui::FileFilter { name: f.name.clone(), extensions: f.extensions.clone() })
            .collect();
        wit::ui::pick_file(title, &wit::ui::FileDialog { save: dialog.save, name: dialog.name.clone(), filters })
            .map_err(error)
    }

    pub fn pick_directory(title: &str, initial: Option<&str>) -> Result<Option<String>, Error> {
        wit::ui::pick_directory(title, initial).map_err(error)
    }
    pub fn open_project(path: &str, new_window: bool) -> Result<(), Error> {
        wit::workspace::open_project(path, new_window).map_err(error)
    }

    pub fn pick_many(title: &str, items: &[PickItem]) -> Result<Option<Vec<String>>, Error> {
        wit::ui::pick_many(title, &pick_items(items)).map_err(error)
    }

    pub fn pick_search(
        title: &str,
        initial: &[PickItem],
        multiple: bool,
        mut search: impl FnMut(&str, Option<&str>) -> Result<PickPage, Error>,
    ) -> Result<Option<Vec<String>>, Error> {
        use wit::ui::PickStep;
        let mut step = wit::ui::pick_search(title, &pick_items(initial), multiple).map_err(error)?;
        loop {
            match step {
                PickStep::Finished(keys) => return Ok(keys),
                PickStep::Search(query) => {
                    let page = search(&query.text, query.cursor.as_deref())
                        .map(|page| wit::ui::PickPage { items: pick_items(&page.items), next: page.next })
                        .map_err(|err| err.to_string());
                    step = wit::ui::pick_reply(page.as_ref().map_err(String::as_str)).map_err(error)?;
                }
            }
        }
    }

    pub fn input(prompt: &str, value: Option<&str>) -> Result<Option<String>, Error> {
        wit::ui::input(prompt, value).map_err(error)
    }

    pub fn input_multiline(prompt: &str, value: Option<&str>) -> Result<Option<String>, Error> {
        wit::ui::input_multiline(prompt, value).map_err(error)
    }

    pub fn read_key() -> Result<Option<String>, Error> {
        wit::ui::read_key().map_err(error)
    }

    pub fn confirm(title: &str, body: &str) -> Result<bool, Error> {
        wit::ui::confirm(title, body).map_err(error)
    }

    pub fn message(kind: NotificationLevel, title: &str, body: &str) -> Result<(), Error> {
        let kind = match kind {
            NotificationLevel::Info => wit::types::NotificationLevel::Info,
            NotificationLevel::Warning => wit::types::NotificationLevel::Warning,
            NotificationLevel::Error => wit::types::NotificationLevel::Error,
        };
        wit::ui::message(kind, title, body).map_err(error)
    }

    pub fn reveal_view(view: &str) -> Result<(), Error> {
        wit::views::reveal(view).map_err(error)
    }

    pub fn reveal_view_at(view: &str, path: &str, range: Range) -> Result<(), Error> {
        wit::views::reveal_at(view, path, range_out(range)).map_err(error)
    }

    pub fn set_view_badge(view: &str, badge: Option<&str>) -> Result<(), Error> {
        wit::views::set_badge(view, badge).map_err(error)
    }

    pub fn locale() -> String {
        wit::ui::locale()
    }

    pub fn appearance() -> Appearance {
        match wit::ui::appearance() {
            wit::ui::ColorScheme::Light => Appearance::Light,
            wit::ui::ColorScheme::Dark => Appearance::Dark,
        }
    }

    pub fn http_environment(path: Option<&str>) -> Option<String> {
        wit::ui::http_environment(path)
    }

    pub fn set_http_environment(path: Option<&str>, environment: Option<&str>) -> Result<(), Error> {
        wit::ui::set_http_environment(path, environment).map_err(error)
    }

    pub fn storage_get(key: &str) -> Result<Option<String>, Error> {
        wit::storage::get(key).map_err(error)
    }

    pub fn storage_set(key: &str, value: &str) -> Result<(), Error> {
        wit::storage::set(key, value).map_err(error)
    }

    pub fn storage_delete(key: &str) -> Result<(), Error> {
        wit::storage::delete(key).map_err(error)
    }

    pub fn storage_keys(prefix: &str) -> Result<Vec<String>, Error> {
        wit::storage::keys(prefix).map_err(error)
    }

    pub fn projects() -> Result<Vec<ProjectRes>, Error> {
        wit::workspace::projects().map_err(error)
    }

    pub fn project_of(path: &str) -> Option<ProjectRes> {
        wit::workspace::project_of(path)
    }

    pub fn invoking_project() -> Option<ProjectRes> {
        wit::workspace::invoking_project()
    }

    pub fn project_root(p: &ProjectRes) -> Result<String, Error> {
        p.root().map_err(error)
    }

    pub fn project_read(p: &ProjectRes, path: &str) -> Result<String, Error> {
        p.read_file(path).map_err(error)
    }

    pub fn project_read_files(p: &ProjectRes, paths: &[&str]) -> Result<Vec<Option<String>>, Error> {
        let paths: Vec<String> = paths.iter().map(|path| (*path).to_owned()).collect();
        p.read_files(&paths).map_err(error)
    }

    pub fn project_read_bytes(p: &ProjectRes, path: &str) -> Result<Vec<u8>, Error> {
        p.read_bytes(path).map_err(error)
    }

    pub fn project_write(p: &ProjectRes, path: &str, text: &str) -> Result<(), Error> {
        p.write_file(path, text).map_err(error)
    }

    pub fn project_document(p: &ProjectRes, path: &str) -> Result<Document, Error> {
        wit::editor::document_at(p, path).map(|d| Document { version: d.version, text: d.text }).map_err(error)
    }

    pub fn project_refresh_line_markers(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        wit::editor::refresh_line_markers(p, path).map_err(error)
    }

    pub fn project_refresh_tab_titles(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        wit::editor::refresh_tab_titles(p, path).map_err(error)
    }

    pub fn project_refresh_rendered_docs(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        wit::editor::refresh_rendered_docs(p, path).map_err(error)
    }

    pub fn project_refresh_inlay_hints(p: &ProjectRes, path: Option<&str>) -> Result<(), Error> {
        wit::editor::refresh_inlay_hints(p, path).map_err(error)
    }

    pub fn project_apply_document_edits(
        p: &ProjectRes,
        path: &str,
        version: u64,
        edits: &[TextEdit],
    ) -> Result<u64, Error> {
        let edits: Vec<wit::types::TextEdit> = edits
            .iter()
            .map(|edit| wit::types::TextEdit { range: range_out(edit.range), text: edit.text.clone() })
            .collect();
        wit::editor::apply_edits_at(p, path, version, &edits).map_err(error)
    }

    pub fn invocation_project(i: InvocationRef<'_>) -> Option<ProjectRes> {
        i.project()
    }

    pub fn invocation_editor(i: InvocationRef<'_>) -> Option<EditorRes> {
        i.editor()
    }

    pub fn invocation_selected_paths(i: InvocationRef<'_>) -> Vec<String> {
        i.selected_paths()
    }

    pub fn invocation_git_action_context(i: InvocationRef<'_>) -> Option<GitActionContext> {
        i.git_action_context().map(|context| GitActionContext {
            repositories: context.repositories,
            branch: context.branch.map(|branch| GitActionBranch {
                name: branch.name,
                full_ref: branch.full_ref,
                remote: branch.remote,
            }),
        })
    }

    pub fn invocation_git_action_commits(i: InvocationRef<'_>) -> Vec<GitActionCommit> {
        i.git_action_commits()
            .into_iter()
            .map(|commit| GitActionCommit { repository: commit.repository, hash: commit.hash, subject: commit.subject })
            .collect()
    }

    pub fn editor_path(e: &EditorRes) -> String {
        e.path()
    }

    pub fn editor_language(e: &EditorRes) -> String {
        e.language()
    }

    pub fn language_for_path(path: &str) -> Option<String> {
        wit::editor::language_for_path(path)
    }

    pub fn editor_document(e: &EditorRes) -> Result<Document, Error> {
        e.document().map(|d| Document { version: d.version, text: d.text }).map_err(error)
    }

    pub fn editor_selections(e: &EditorRes) -> Result<Vec<Range>, Error> {
        e.selections().map(|s| s.into_iter().map(range_in).collect()).map_err(error)
    }

    pub fn editor_visible_lines(e: &EditorRes) -> Result<Option<(u32, u32)>, Error> {
        e.visible_lines().map_err(error)
    }

    pub fn editor_apply(e: &EditorRes, version: u64, edits: &[TextEdit]) -> Result<u64, Error> {
        let edits: Vec<wit::types::TextEdit> =
            edits.iter().map(|t| wit::types::TextEdit { range: range_out(t.range), text: t.text.clone() }).collect();
        e.apply_edits(version, &edits).map_err(error)
    }

    pub fn open_editors() -> Result<Vec<OpenEditor>, Error> {
        wit::editor::open_editors()
            .map(|v| {
                v.into_iter()
                    .map(|e| OpenEditor { path: e.path, language: e.language, dirty: e.dirty, active: e.active })
                    .collect()
            })
            .map_err(error)
    }
    pub fn editor_open(path: &str, selection: Option<Range>) -> Result<(), Error> {
        wit::editor::open(path, selection.map(range_out)).map_err(error)
    }
    pub fn editor_open_as_text(path: &str, selection: Option<Range>) -> Result<(), Error> {
        wit::editor::open_as_text(path, selection.map(range_out)).map_err(error)
    }
    pub fn editor_set_selections(e: &EditorRes, ranges: &[Range]) -> Result<(), Error> {
        e.set_selections(&ranges.iter().copied().map(range_out).collect::<Vec<_>>()).map_err(error)
    }
    pub fn editor_reveal(e: &EditorRes, range: Range) -> Result<(), Error> {
        e.reveal(range_out(range)).map_err(error)
    }
    pub fn project_search_text(p: &ProjectRes, q: &TextQuery, limit: u32) -> Result<TextSearch, Error> {
        let q = wit::workspace::TextQuery {
            pattern: q.pattern.clone(),
            regex: q.regex,
            case_sensitive: q.case_sensitive,
            whole_word: q.whole_word,
            include: q.include.clone(),
            exclude: q.exclude.clone(),
        };
        p.search_text(&q, limit)
            .map(|s| TextSearch {
                limit_hit: s.limit_hit,
                matches: s
                    .matches
                    .into_iter()
                    .map(|m| TextMatch {
                        location: Location { path: m.location.path, range: range_in(m.location.range) },
                        line: m.line,
                    })
                    .collect(),
            })
            .map_err(error)
    }
    fn diagnostic_in(d: wit::diagnostics::Diagnostic) -> Diagnostic {
        Diagnostic {
            range: range_in(d.range),
            severity: match d.severity {
                wit::diagnostics::Severity::Error => Severity::Error,
                wit::diagnostics::Severity::Warning => Severity::Warning,
                wit::diagnostics::Severity::Info => Severity::Info,
                wit::diagnostics::Severity::Hint => Severity::Hint,
            },
            message: d.message,
            code: d.code,
            source: d.source,
            unnecessary: d.tags.iter().any(|s| s == "unnecessary"),
            deprecated: d.tags.iter().any(|s| s == "deprecated"),
            related: d
                .related
                .into_iter()
                .map(|r| RelatedInformation {
                    location: Location { path: r.location.path, range: range_in(r.location.range) },
                    message: r.message,
                })
                .collect(),
        }
    }
    pub fn problems(path: Option<&str>) -> Result<Vec<FileProblems>, Error> {
        wit::diagnostics::problems(path)
            .map(|v| {
                v.into_iter()
                    .map(|f| FileProblems {
                        path: f.path,
                        source: f.source,
                        diagnostics: f.diagnostics.into_iter().map(diagnostic_in).collect(),
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn set_decorations(path: &str, set: &str, items: &[Decoration]) -> Result<(), Error> {
        let items = items
            .iter()
            .map(|d| wit::decorations::Decoration {
                range: range_out(d.range),
                style: d.style.clone(),
                hover: d.hover.clone(),
                after: d.after.clone(),
            })
            .collect::<Vec<_>>();
        wit::decorations::set(path, set, &items).map_err(error)
    }
    pub fn set_markdown_decorations(path: &str, set: &str, items: &[MarkdownDecoration]) -> Result<(), Error> {
        let items = items
            .iter()
            .map(|d| wit::decorations::MarkdownDecoration {
                range: range_out(d.range),
                style: d.style.clone(),
                hover: d.hover.clone(),
                after: d.after.clone(),
                markdown_hover: d.markdown_hover.clone(),
            })
            .collect::<Vec<_>>();
        wit::decorations::set_markdown(path, set, &items).map_err(error)
    }
    pub fn set_styled_decorations(path: &str, set: &str, items: &[StyledDecoration]) -> Result<(), Error> {
        let items = items
            .iter()
            .map(|d| wit::decorations::StyledDecoration {
                range: range_out(d.range),
                style: d.style.clone(),
                hover: d.hover.clone(),
                after: d.after.clone(),
                markdown_hover: d.markdown_hover.clone(),
                colors: d.colors.as_ref().map(|c| wit::decorations::DecorationColors {
                    foreground: c.foreground.clone(),
                    background: c.background.clone(),
                }),
            })
            .collect::<Vec<_>>();
        wit::decorations::set_styled(path, set, &items).map_err(error)
    }
    fn card_action(a: &CardAction) -> wit::types::CardAction {
        wit::types::CardAction {
            icon: a.icon.clone(),
            label: a.label.clone(),
            tooltip: a.tooltip.clone(),
            command: a.command.clone(),
            argument: a.argument.clone(),
        }
    }
    pub fn set_editor_notice(path: &str, id: &str, notice: &EditorNotice) -> Result<(), Error> {
        let notice = wit::decorations::EditorNotice {
            level: notice.level.clone(),
            text: notice.text.clone(),
            icon: notice.icon.clone(),
            actions: notice.actions.iter().map(card_action).collect(),
        };
        wit::decorations::set_editor_notice(path, id, &notice).map_err(error)
    }
    pub fn clear_editor_notice(path: Option<&str>, id: &str) -> Result<(), Error> {
        wit::decorations::clear_editor_notice(path, id).map_err(error)
    }
    pub fn set_actionable_decorations(path: &str, set: &str, items: &[ActionableDecoration]) -> Result<(), Error> {
        let items = items
            .iter()
            .map(|d| wit::decorations::ActionableDecoration {
                range: range_out(d.range),
                style: d.style.clone(),
                hover: d.hover.clone(),
                after: d.after.clone(),
                markdown_hover: d.markdown_hover.clone(),
                colors: d.colors.as_ref().map(|c| wit::decorations::DecorationColors {
                    foreground: c.foreground.clone(),
                    background: c.background.clone(),
                }),
                actions: d.actions.iter().map(card_action).collect(),
            })
            .collect::<Vec<_>>();
        wit::decorations::set_actionable(path, set, &items).map_err(error)
    }
    pub fn set_inline_labels(path: &str, set: &str, items: &[InlineLabel]) -> Result<(), Error> {
        let items = items
            .iter()
            .map(|d| wit::decorations::InlineLabel {
                position: wit::types::Position { line: d.position.line, character: d.position.character },
                text: d.text.clone(),
                colors: d.colors.as_ref().map(|c| wit::decorations::DecorationColors {
                    foreground: c.foreground.clone(),
                    background: c.background.clone(),
                }),
            })
            .collect::<Vec<_>>();
        wit::decorations::set_labels(path, set, &items).map_err(error)
    }
    fn decoration_font_out(font: &DecorationFont) -> wit::decorations::DecorationFont {
        use wit::decorations as w;
        w::DecorationFont {
            family: font.family.map(|family| match family {
                DecorationFontFamily::Editor => w::DecorationFontFamily::Editor,
                DecorationFontFamily::Monospace => w::DecorationFontFamily::Monospace,
                DecorationFontFamily::Ui => w::DecorationFontFamily::Ui,
            }),
            size_percent: font.size_percent,
            weight: font.weight.map(|weight| match weight {
                DecorationFontWeight::Normal => w::DecorationFontWeight::Normal,
                DecorationFontWeight::Medium => w::DecorationFontWeight::Medium,
                DecorationFontWeight::Semibold => w::DecorationFontWeight::Semibold,
                DecorationFontWeight::Bold => w::DecorationFontWeight::Bold,
            }),
            style: font.style.map(|style| match style {
                DecorationFontStyle::Normal => w::DecorationFontStyle::Normal,
                DecorationFontStyle::Italic => w::DecorationFontStyle::Italic,
            }),
        }
    }
    pub fn set_font_decorations(path: &str, set: &str, items: &[FontDecoration]) -> Result<(), Error> {
        let items = items
            .iter()
            .map(|d| wit::decorations::FontDecoration {
                range: range_out(d.range),
                style: d.style.clone(),
                hover: d.hover.clone(),
                after: d.after.clone(),
                markdown_hover: d.markdown_hover.clone(),
                colors: d.colors.as_ref().map(|c| wit::decorations::DecorationColors {
                    foreground: c.foreground.clone(),
                    background: c.background.clone(),
                }),
                actions: d.actions.iter().map(card_action).collect(),
                font: d.font.as_ref().map(decoration_font_out),
            })
            .collect::<Vec<_>>();
        wit::decorations::set_fonts(path, set, &items).map_err(error)
    }
    pub fn set_font_labels(path: &str, set: &str, items: &[FontInlineLabel]) -> Result<(), Error> {
        let items = items
            .iter()
            .map(|d| wit::decorations::FontInlineLabel {
                position: wit::types::Position { line: d.position.line, character: d.position.character },
                text: d.text.clone(),
                colors: d.colors.as_ref().map(|c| wit::decorations::DecorationColors {
                    foreground: c.foreground.clone(),
                    background: c.background.clone(),
                }),
                font: d.font.as_ref().map(decoration_font_out),
            })
            .collect::<Vec<_>>();
        wit::decorations::set_label_fonts(path, set, &items).map_err(error)
    }
    pub fn clear_decorations(set: &str) -> Result<(), Error> {
        wit::decorations::clear(set).map_err(error)
    }
    pub fn set_file_decoration(path: &str, set: &str, item: &FileDecoration) -> Result<(), Error> {
        wit::decorations::set_file(
            path,
            set,
            &wit::decorations::FileDecoration {
                badge: item.badge.clone(),
                style: item.style.clone(),
                tooltip: item.tooltip.clone(),
            },
        )
        .map_err(error)
    }
    pub fn clear_file_decorations(set: &str) -> Result<(), Error> {
        wit::decorations::clear_file(set).map_err(error)
    }
    pub fn set_file_note(path: &str, set: &str, note: &str, tooltip: Option<&str>) -> Result<(), Error> {
        wit::decorations::set_file_note(path, set, note, tooltip).map_err(error)
    }
    pub fn set_file_icon(path: &str, set: &str, icon: &str, tooltip: Option<&str>) -> Result<(), Error> {
        wit::decorations::set_file_icon(path, set, icon, tooltip).map_err(error)
    }
    pub fn set_file_icons(set: &str, items: &[(String, String)]) -> Result<(), Error> {
        wit::decorations::set_file_icons(set, items).map_err(error)
    }
    pub fn vcs_log(p: &ProjectRes, path: Option<&str>, limit: u32) -> Result<Vec<CommitInfo>, Error> {
        wit::vcs::log(p, path, limit)
            .map(|v| {
                v.into_iter()
                    .map(|c| CommitInfo {
                        id: c.id,
                        short_id: c.short_id,
                        author: c.author,
                        author_email: c.author_email,
                        date: c.date,
                        subject: c.subject,
                        body: c.body,
                        parents: c.parents,
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn vcs_blame(p: &ProjectRes, path: &str) -> Result<Vec<BlameLine>, Error> {
        wit::vcs::blame(p, path)
            .map(|v| {
                v.into_iter()
                    .map(|c| BlameLine {
                        line: c.line,
                        commit: c.commit,
                        author: c.author,
                        date: c.date,
                        summary: c.summary,
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn vcs_diff(p: &ProjectRes, path: Option<&str>, against: Option<&str>) -> Result<Option<String>, Error> {
        wit::vcs::diff(p, path, against).map_err(error)
    }
    pub fn vcs_status(p: &ProjectRes) -> Result<Option<RepositoryStatus>, Error> {
        wit::vcs::status(p)
            .map(|s| {
                s.map(|s| RepositoryStatus {
                    root: s.root,
                    branch: s.branch,
                    commit: s.commit,
                    upstream: s.upstream,
                    ahead: s.ahead,
                    behind: s.behind,
                    operation: s.operation,
                    changed_files: s.changed_files,
                })
            })
            .map_err(error)
    }

    pub fn vcs_fetch(p: &ProjectRes) -> Result<(), Error> {
        wit::vcs::fetch(p).map_err(error)
    }

    pub fn vcs_mark_resolved(p: &ProjectRes, path: &str) -> Result<(), Error> {
        wit::vcs::mark_resolved(p, path).map_err(error)
    }

    pub fn vcs_remotes(p: &ProjectRes) -> Result<Vec<(String, String)>, Error> {
        wit::vcs::remotes(p).map_err(error)
    }

    pub fn vcs_roots(p: &ProjectRes) -> Result<Vec<String>, Error> {
        wit::vcs::roots(p).map_err(error)
    }

    pub fn vcs_repository_at(p: &ProjectRes, path: &str) -> Result<Option<RepositoryInfo>, Error> {
        wit::vcs::repository_at(p, path)
            .map(|r| {
                r.map(|r| RepositoryInfo {
                    root: r.root,
                    relative_path: r.relative_path,
                    branch: r.branch,
                    commit: r.commit,
                    upstream: r.upstream,
                    ahead: r.ahead,
                    remotes: r.remotes,
                })
            })
            .map_err(error)
    }

    pub fn pending_commit() -> Result<Option<CommitDraft>, Error> {
        wit::commit::pending_commit().map(|d| d.map(__draft_in)).map_err(error)
    }

    pub fn set_commit_message(revision: u64, message: &str) -> Result<(), Error> {
        wit::commit::set_commit_message(revision, message).map_err(error)
    }

    #[doc(hidden)]
    pub fn __draft_in(d: wit::commit::CommitDraft) -> CommitDraft {
        CommitDraft {
            revision: d.revision,
            message: d.message,
            amend: d.amend,
            changes: d
                .changes
                .into_iter()
                .map(|c| CommitChange {
                    repository: c.repository,
                    path: c.path,
                    old_path: c.old_path,
                    status: c.status,
                    diff: c.diff,
                    truncated: c.truncated,
                })
                .collect(),
        }
    }

    pub fn subscribe_paths(kind: &str, globs: &[&str]) -> Result<(), Error> {
        wit::events::subscribe_paths(kind, &globs.iter().map(|g| (*g).to_owned()).collect::<Vec<_>>()).map_err(error)
    }

    pub fn subscribe_paths_with_options(kind: &str, options: &crate::SubscriptionOptions) -> Result<(), Error> {
        let opts = wit::events::SubscriptionOptions { globs: options.globs.clone(), debounce_ms: options.debounce_ms };
        wit::events::subscribe_paths_with_options(kind, &opts).map_err(error)
    }

    pub fn current_input_method() -> Result<Option<InputMethodSnapshot>, Error> {
        wit::events::current_input_method()
            .map(|snapshot| {
                snapshot.map(|s| InputMethodSnapshot {
                    source_id: s.source_id,
                    language: s.language,
                    ime_open: s.ime_open,
                })
            })
            .map_err(error)
    }

    pub fn subscribe(k: EventKind) -> Result<(), Error> {
        wit::events::subscribe(k.name()).map_err(error)
    }

    pub fn watch_paths(paths: &[&str]) -> Result<(), Error> {
        wit::events::watch_paths(&paths.iter().map(|p| (*p).to_owned()).collect::<Vec<_>>()).map_err(error)
    }

    pub fn unsubscribe(k: EventKind) {
        wit::events::unsubscribe(k.name())
    }

    pub fn schedule(id: &str, after_ms: u32) -> Result<(), Error> {
        wit::events::schedule(id, after_ms).map_err(error)
    }

    pub fn cancel_schedule(id: &str) {
        wit::events::cancel_schedule(id)
    }

    pub fn call_budget() -> CallBudget {
        let budget = wit::call_budget::remaining();
        CallBudget { answer_ms: budget.answer_ms, interrupt_ms: budget.interrupt_ms }
    }

    pub fn begin_task(title: &str, cancellable: bool) -> TaskRes {
        wit::tasks::begin(title, cancellable)
    }

    pub fn begin_detached_task(id: &str, title: &str) -> Result<TaskRes, Error> {
        wit::tasks::begin_detached(id, title).map_err(error)
    }

    pub fn task_report(t: &TaskRes, done: u32, total: Option<u32>, message: Option<&str>) {
        t.report(done, total, message)
    }

    pub fn task_cancelled(t: &TaskRes) -> bool {
        t.is_cancelled()
    }

    pub fn project_symbols(p: &ProjectRes, query: &str, limit: u32) -> Result<Vec<SymbolInfo>, Error> {
        p.symbols(query, limit)
            .map(|symbols| {
                symbols
                    .into_iter()
                    .map(|s| SymbolInfo {
                        name: s.name,
                        kind: s.kind,
                        container: s.container,
                        location: Location { path: s.location.path, range: range_from(s.location.range) },
                    })
                    .collect()
            })
            .map_err(error)
    }

    pub fn project_find(p: &ProjectRes, glob: &str, limit: u32) -> Result<Vec<String>, Error> {
        p.find_files(glob, limit).map_err(error)
    }

    pub fn project_exists(p: &ProjectRes, path: &str) -> Result<bool, Error> {
        p.exists(path).map_err(error)
    }

    pub fn project_stat(p: &ProjectRes, path: &str) -> Result<FileStat, Error> {
        p.stat(path).map(file_stat).map_err(error)
    }

    pub fn project_generation(p: &ProjectRes) -> Result<u64, Error> {
        p.generation().map_err(error)
    }

    fn file_kind(kind: wit::workspace::FileKind) -> FileKind {
        use wit::workspace::FileKind as K;
        match kind {
            K::File => FileKind::File,
            K::Directory => FileKind::Directory,
            K::Symlink => FileKind::Symlink,
            K::Other => FileKind::Other,
        }
    }

    fn file_stat(s: wit::workspace::FileStat) -> FileStat {
        FileStat { kind: file_kind(s.kind), size: s.size, modified: s.modified }
    }

    pub fn fs_read_file(path: &str) -> Result<String, Error> {
        wit::fs::read_file(path).map_err(error)
    }

    pub fn fs_read_bytes(path: &str) -> Result<Vec<u8>, Error> {
        wit::fs::read_bytes(path).map_err(error)
    }

    pub fn fs_read_range(path: &str, offset: u64, max: u32) -> Result<super::fs::ByteRange, Error> {
        let range = wit::fs::read_range(path, offset, max).map_err(error)?;
        Ok(super::fs::ByteRange { offset: range.offset, data: range.data, size: range.size })
    }

    pub fn fs_source_version_of(path: &str) -> Result<super::fs::SourceVersion, Error> {
        let v = wit::fs::source_version_of(path).map_err(error)?;
        Ok(super::fs::SourceVersion { size: v.size, revision: v.revision })
    }

    pub type WriteSessionRes = wit::fs::WriteSession;

    pub fn fs_begin_write(source: &str, expected_revision: &str, target: &str) -> Result<WriteSessionRes, Error> {
        wit::fs::begin_write(source, expected_revision, target).map_err(error)
    }

    pub fn fs_copy_range(session: &WriteSessionRes, offset: u64, length: u64) -> Result<(), Error> {
        session.copy_range(offset, length).map_err(error)
    }

    pub fn fs_append(session: &WriteSessionRes, data: &[u8]) -> Result<(), Error> {
        session.append(data).map_err(error)
    }

    pub fn fs_commit(session: WriteSessionRes) -> Result<(), Error> {
        wit::fs::commit(session).map_err(error)
    }

    pub fn fs_stat(path: &str) -> Result<FileStat, Error> {
        wit::fs::stat(path).map(file_stat).map_err(error)
    }

    pub fn fs_read_dir(path: &str) -> Result<Vec<super::fs::DirEntry>, Error> {
        let entries = wit::fs::read_dir(path).map_err(error)?;
        Ok(entries.into_iter().map(|e| super::fs::DirEntry { name: e.name, kind: file_kind(e.kind) }).collect())
    }

    pub fn fs_plugin_dir() -> Result<String, Error> {
        wit::fs::plugin_dir().map_err(error)
    }

    pub fn fs_write_file(path: &str, text: &str) -> Result<(), Error> {
        wit::fs::write_file(path, text).map_err(error)
    }

    pub fn fs_write_bytes(path: &str, bytes: &[u8]) -> Result<(), Error> {
        wit::fs::write_bytes(path, bytes).map_err(error)
    }

    pub fn diagnostic_to(d: &Diagnostic) -> wit::diagnostics::Diagnostic {
        use wit::diagnostics::{Diagnostic as D, RelatedInformation as R, Severity as S};
        D {
            range: range_out(d.range),
            severity: match d.severity {
                Severity::Error => S::Error,
                Severity::Warning => S::Warning,
                Severity::Info => S::Info,
                Severity::Hint => S::Hint,
            },
            message: d.message.clone(),
            code: d.code.clone(),
            source: d.source.clone(),
            tags: [(d.unnecessary, "unnecessary"), (d.deprecated, "deprecated")]
                .into_iter()
                .filter(|(on, _)| *on)
                .map(|(_, tag)| tag.to_owned())
                .collect(),
            related: d
                .related
                .iter()
                .map(|r| R {
                    location: wit::types::Location {
                        path: r.location.path.clone(),
                        range: range_out(r.location.range),
                    },
                    message: r.message.clone(),
                })
                .collect(),
        }
    }

    pub fn publish_diagnostics(path: &str, items: &[Diagnostic]) -> Result<(), Error> {
        let items: Vec<_> = items.iter().map(diagnostic_to).collect();
        wit::diagnostics::publish(path, &items).map_err(error)
    }

    fn net_request(req: &HttpRequest) -> wit::net::Request {
        wit::net::Request {
            method: req.method.clone(),
            url: req.url.clone(),
            headers: req.headers.iter().map(|(n, v)| wit::net::Header { name: n.clone(), value: v.clone() }).collect(),
            body: req.body.clone(),
            timeout_ms: req.timeout_ms,
        }
    }

    fn net_options(options: &HttpOptions) -> wit::net::RequestOptions {
        wit::net::RequestOptions { follow_redirects: options.follow_redirects }
    }

    pub type ResponseStreamRes = wit::net::ResponseStream;

    pub fn fetch_stream(req: &HttpRequest) -> Result<ResponseStreamRes, Error> {
        wit::net::fetch_stream(&net_request(req)).map_err(error)
    }
    pub fn fetch_stream_with_options(req: &HttpRequest, options: &HttpOptions) -> Result<ResponseStreamRes, Error> {
        wit::net::fetch_stream_with_options(&net_request(req), net_options(options)).map_err(error)
    }
    pub fn response_stream_status(r: &ResponseStreamRes) -> u16 {
        r.status()
    }
    pub fn response_stream_headers(r: &ResponseStreamRes) -> Vec<(String, String)> {
        r.headers().into_iter().map(|h| (h.name, h.value)).collect()
    }
    pub fn response_stream_read(r: &ResponseStreamRes, max: u32, timeout: u32) -> Result<(Vec<u8>, bool), Error> {
        r.read(max, timeout).map(|c| (c.bytes, c.done)).map_err(error)
    }
    pub fn response_stream_close(r: &ResponseStreamRes) {
        r.close()
    }

    fn http_response(r: wit::net::Response) -> HttpResponse {
        HttpResponse {
            status: r.status,
            headers: r.headers.into_iter().map(|h| (h.name, h.value)).collect(),
            body: r.body,
        }
    }

    pub fn fetch(req: &HttpRequest) -> Result<HttpResponse, Error> {
        wit::net::fetch(&net_request(req)).map(http_response).map_err(error)
    }
    pub fn fetch_with_options(req: &HttpRequest, options: &HttpOptions) -> Result<HttpResponse, Error> {
        wit::net::fetch_with_options(&net_request(req), net_options(options)).map(http_response).map_err(error)
    }

    pub type PendingResponseRes = wit::net::PendingResponse;

    pub fn start_fetch(req: &HttpRequest, timer: Option<&str>) -> Result<PendingResponseRes, Error> {
        wit::net::start(&net_request(req), timer).map_err(error)
    }
    pub fn start_fetch_with_options(
        req: &HttpRequest,
        timer: Option<&str>,
        options: &HttpOptions,
    ) -> Result<PendingResponseRes, Error> {
        wit::net::start_with_options(&net_request(req), timer, net_options(options)).map_err(error)
    }
    pub fn pending_response_id(p: &PendingResponseRes) -> u64 {
        p.id()
    }
    pub fn pending_response_poll(p: &PendingResponseRes) -> Option<Result<HttpResponse, Error>> {
        p.poll().map(|r| r.map(http_response).map_err(error))
    }
    pub fn pending_response_cancel(p: &PendingResponseRes) {
        p.cancel()
    }

    pub type WebSocketRes = wit::net::Websocket;

    pub fn websocket_connect(project: &ProjectRes, req: &WebSocketRequest) -> Result<WebSocketRes, Error> {
        let request = wit::net::WebsocketRequest {
            url: req.url.clone(),
            headers: req
                .headers
                .iter()
                .map(|(name, value)| wit::net::Header { name: name.clone(), value: value.clone() })
                .collect(),
            subprotocol: req.subprotocol.clone(),
        };
        wit::net::websocket_connect(project, &request).map_err(error)
    }

    pub fn websocket_id(connection: &WebSocketRes) -> u64 {
        connection.id()
    }

    pub fn websocket_send(connection: &WebSocketRes, bytes: &[u8]) -> Result<(), Error> {
        connection.send(bytes).map_err(error)
    }

    pub fn websocket_send_text(connection: &WebSocketRes, text: &str) -> Result<(), Error> {
        connection.send_text(text).map_err(error)
    }

    pub fn websocket_drain(connection: &WebSocketRes, limit: u32) -> Result<WebSocketBatch, Error> {
        connection
            .drain(limit)
            .map(|batch| WebSocketBatch { messages: batch.messages, closed: batch.closed })
            .map_err(error)
    }

    pub fn websocket_close(connection: &WebSocketRes) -> Result<(), Error> {
        connection.close().map_err(error)
    }

    pub fn secret_set(name: &str, value: &str) -> Result<(), Error> {
        wit::secrets::set(name, value).map_err(error)
    }
    pub fn secret_delete(name: &str) -> Result<(), Error> {
        wit::secrets::delete(name).map_err(error)
    }
    pub type LoopbackRes = wit::auth::Loopback;
    pub fn begin_loopback(path: &str) -> Result<LoopbackRes, Error> {
        wit::auth::begin_loopback(path).map_err(error)
    }
    pub fn begin_loopback_port(path: &str, port: u16) -> Result<LoopbackRes, Error> {
        wit::auth::begin_loopback_port(path, port).map_err(error)
    }
    pub fn loopback_uri(l: &LoopbackRes) -> String {
        l.redirect_uri()
    }
    pub fn loopback_wait(l: &LoopbackRes, timeout_ms: u32) -> Result<Option<String>, Error> {
        l.wait(timeout_ms).map_err(error)
    }
    pub fn output_append(channel: &str, text: &str) -> Result<(), Error> {
        wit::output::append(channel, text).map_err(error)
    }
    pub fn output_clear(channel: &str) -> Result<(), Error> {
        wit::output::clear(channel).map_err(error)
    }
    pub fn output_reveal(channel: &str) -> Result<(), Error> {
        wit::output::reveal(channel).map_err(error)
    }
    pub fn secret_is_set(name: &str) -> bool {
        wit::secrets::is_set(name)
    }

    pub fn refresh_view(view: &str) {
        wit::views::refresh(view)
    }

    pub fn refresh_project_view(view_id: &str, directory: Option<&str>) -> Result<(), Error> {
        wit::project_view::refresh(view_id, directory).map_err(error)
    }

    pub fn select_in_project_view(view_id: &str, path: &str, focus: Option<bool>) -> Result<(), Error> {
        wit::project_view::select_in(view_id, path, focus).map_err(error)
    }

    pub fn post_view_message(view: &str, message: &str) -> Result<(), Error> {
        wit::views::post_message(view, message).map_err(error)
    }

    fn content_action_to(v: &crate::ContentAction) -> wit::views::ContentAction {
        wit::views::ContentAction {
            id: v.id.clone(),
            label: v.label.clone(),
            icon: v.icon.clone(),
            primary: v.primary,
            save: v.save,
        }
    }

    fn content_tab_to(v: &crate::ContentTab) -> wit::views::ContentTab {
        wit::views::ContentTab {
            key: v.key.clone(),
            title: v.title.clone(),
            file_name: v.file_name.clone(),
            language: v.language.clone(),
            content: v.content.clone(),
            read_only: v.read_only,
            actions: v.actions.iter().map(content_action_to).collect(),
        }
    }

    fn content_diff_to(v: &crate::ContentDiff) -> wit::views::ContentDiff {
        wit::views::ContentDiff {
            left: v.left.clone(),
            right: v.right.clone(),
            left_label: v.left_label.clone(),
            right_label: v.right_label.clone(),
            title: v.title.clone(),
        }
    }

    fn file_diff_to(v: &crate::FileDiff) -> wit::views::FileDiff {
        wit::views::FileDiff {
            left: v.left.clone(),
            right: v.right.clone(),
            left_label: v.left_label.clone(),
            right_label: v.right_label.clone(),
            title: v.title.clone(),
        }
    }

    fn content_tab_reply_to(v: &crate::ContentTabReply) -> wit::views::ContentTabReply {
        wit::views::ContentTabReply {
            content: v.content.clone(),
            saved: v.saved,
            read_only: v.read_only,
            status: v.status.clone(),
            error: v.error.clone(),
            diff: v.diff.as_ref().map(content_diff_to),
        }
    }

    pub fn database_table_schema(project: &ProjectRes, table: &DatabaseTableRef) -> Result<DatabaseTableSchema, Error> {
        use wit::database as db;
        let s = wit::database::describe_table(
            project,
            &db::TableRef {
                source_id: table.source_id.clone(),
                catalog: table.catalog.clone(),
                schema: table.schema.clone(),
                table: table.table.clone(),
            },
        )
        .map_err(error)?;
        Ok(DatabaseTableSchema {
            comment: s.comment,
            columns: s
                .columns
                .into_iter()
                .map(|c| DatabaseColumn {
                    name: c.name,
                    data_type: c.data_type,
                    nullable: c.nullable,
                    default_value: c.default_value,
                    primary_key: c.primary_key,
                    comment: c.comment,
                })
                .collect(),
            indexes: s
                .indexes
                .into_iter()
                .map(|i| DatabaseIndex { name: i.name, unique: i.unique, columns: i.columns })
                .collect(),
            foreign_keys: s
                .foreign_keys
                .into_iter()
                .map(|f| DatabaseForeignKey {
                    columns: f.columns,
                    referenced_schema: f.referenced_schema,
                    referenced_table: f.referenced_table,
                    referenced_columns: f.referenced_columns,
                })
                .collect(),
        })
    }
    pub fn database_connected_sources(project: &ProjectRes) -> Result<Vec<ConnectedDataSource>, Error> {
        let rows = wit::database::connected_sources(project).map_err(error)?;
        Ok(rows
            .into_iter()
            .map(|s| ConnectedDataSource {
                source_id: s.source_id,
                name: s.name,
                driver: s.driver,
                database: s.database,
            })
            .collect())
    }
    pub fn database_list_schemas(project: &ProjectRes, source_id: &str) -> Result<Vec<String>, Error> {
        wit::database::list_schemas(project, source_id).map_err(error)
    }
    pub fn database_list_tables(
        project: &ProjectRes,
        source_id: &str,
        schema: &str,
    ) -> Result<Vec<DatabaseTableSummary>, Error> {
        let tables = wit::database::list_tables(project, source_id, schema).map_err(error)?;
        Ok(tables
            .into_iter()
            .map(|t| DatabaseTableSummary { name: t.name, kind: t.kind, comment: t.comment })
            .collect())
    }
    pub fn database_execute_query(
        project: &ProjectRes,
        source_id: &str,
        sql: &str,
        max_rows: Option<u32>,
    ) -> Result<DatabaseQueryResult, Error> {
        let r = wit::database::execute_query(project, source_id, sql, max_rows).map_err(error)?;
        Ok(DatabaseQueryResult {
            columns: r
                .columns
                .into_iter()
                .map(|c| DatabaseQueryColumn { name: c.name, type_name: c.type_name })
                .collect(),
            rows: r.rows,
            affected: r.affected,
            has_more: r.has_more,
            elapsed_ms: r.elapsed_ms,
        })
    }
    pub fn database_upsert(project: &ProjectRes, source: &PluginDataSource) -> Result<(), Error> {
        wit::database::upsert_source(
            project,
            &wit::database::DataSource {
                id: source.id.clone(),
                name: source.name.clone(),
                driver: source.driver.clone(),
                host: source.host.clone(),
                port: source.port,
                database: source.database.clone(),
                user: source.user.clone(),
                url: source.url.clone(),
                options: source.options.clone(),
            },
        )
        .map_err(error)
    }
    pub fn database_remove(project: &ProjectRes, id: &str) -> Result<(), Error> {
        wit::database::remove_source(project, id).map_err(error)
    }
    pub fn database_sources(project: &ProjectRes) -> Result<Vec<String>, Error> {
        wit::database::sources(project).map_err(error)
    }
    pub fn database_credential(project: &ProjectRes, id: &str, password: &str) -> Result<(), Error> {
        wit::database::set_credential(project, id, password).map_err(error)
    }
    pub fn database_connect(project: &ProjectRes, id: &str) -> Result<(), Error> {
        wit::database::connect(project, id).map_err(error)
    }
    pub fn database_open_console(
        project: &ProjectRes,
        source_id: &str,
        sql: Option<&str>,
        schema: Option<&str>,
    ) -> Result<(), Error> {
        wit::database::open_console(project, source_id, sql, schema).map_err(error)
    }
    pub fn database_open_table_data(project: &ProjectRes, table: &DatabaseTableRef) -> Result<(), Error> {
        wit::database::open_table_data(
            project,
            &wit::database::TableRef {
                source_id: table.source_id.clone(),
                catalog: table.catalog.clone(),
                schema: table.schema.clone(),
                table: table.table.clone(),
            },
        )
        .map_err(error)
    }
    fn ssh_remote_entry(e: wit::ssh::RemoteEntry) -> SshRemoteEntry {
        SshRemoteEntry {
            name: e.name,
            path: e.path,
            is_dir: e.is_dir,
            is_symlink: e.is_symlink,
            size: e.size,
            mtime: e.mtime,
            permissions: e.permissions,
        }
    }
    pub fn ssh_list_hosts(project: &ProjectRes) -> Result<Vec<SshHostInfo>, Error> {
        let hosts = wit::ssh::list_hosts(project).map_err(error)?;
        Ok(hosts
            .into_iter()
            .map(|h| SshHostInfo {
                id: h.id,
                name: h.name,
                label: h.label,
                host: h.host,
                port: h.port,
                user: h.user,
                auth: match h.auth {
                    wit::ssh::AuthKind::Password => SshAuthKind::Password,
                    wit::ssh::AuthKind::KeyPair => SshAuthKind::KeyPair,
                    wit::ssh::AuthKind::OpenSsh => SshAuthKind::OpenSsh,
                },
                start_directory: h.start_directory,
                has_proxy: h.has_proxy,
            })
            .collect())
    }
    pub fn ssh_upload_file(project: &ProjectRes, req: &SshUploadRequest) -> Result<SshTransferResult, Error> {
        let r = wit::ssh::upload_file(
            project,
            &wit::ssh::UploadRequest {
                host_id: req.host_id.clone(),
                local_path: req.local_path.clone(),
                remote_path: req.remote_path.clone(),
                preserve_mtime: req.preserve_mtime,
                timeout_ms: req.timeout_ms,
            },
        )
        .map_err(error)?;
        Ok(SshTransferResult { remote_path: r.remote_path, bytes: r.bytes, elapsed_ms: r.elapsed_ms })
    }
    pub fn ssh_download_file(project: &ProjectRes, req: &SshDownloadRequest) -> Result<SshTransferResult, Error> {
        let r = wit::ssh::download_file(
            project,
            &wit::ssh::DownloadRequest {
                host_id: req.host_id.clone(),
                remote_path: req.remote_path.clone(),
                local_path: req.local_path.clone(),
                timeout_ms: req.timeout_ms,
            },
        )
        .map_err(error)?;
        Ok(SshTransferResult { remote_path: r.remote_path, bytes: r.bytes, elapsed_ms: r.elapsed_ms })
    }
    pub fn ssh_stat(project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<Option<SshRemoteEntry>, Error> {
        let entry = wit::ssh::stat(project, host_id, remote_path).map_err(error)?;
        Ok(entry.map(ssh_remote_entry))
    }
    pub fn ssh_list_dir(project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<Vec<SshRemoteEntry>, Error> {
        let entries = wit::ssh::list_dir(project, host_id, remote_path).map_err(error)?;
        Ok(entries.into_iter().map(ssh_remote_entry).collect())
    }
    pub fn ssh_mkdir(project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<(), Error> {
        wit::ssh::mkdir(project, host_id, remote_path).map_err(error)
    }
    pub fn ssh_remove(project: &ProjectRes, host_id: &str, remote_path: &str) -> Result<(), Error> {
        wit::ssh::remove(project, host_id, remote_path).map_err(error)
    }
    pub fn ssh_exec(project: &ProjectRes, req: &SshExecRequest) -> Result<SshExecResult, Error> {
        let r = wit::ssh::exec(
            project,
            &wit::ssh::ExecRequest {
                host_id: req.host_id.clone(),
                command: req.command.clone(),
                cwd: req.cwd.clone(),
                stdin: req.stdin.clone(),
                timeout_ms: req.timeout_ms,
                raw: req.raw,
            },
        )
        .map_err(error)?;
        Ok(SshExecResult {
            exit_code: r.exit_code,
            stdout: r.stdout,
            stderr: r.stderr,
            truncated: r.truncated,
            elapsed_ms: r.elapsed_ms,
        })
    }
    pub fn ssh_open_terminal(project: &ProjectRes, host_id: &str, directory: Option<&str>) -> Result<(), Error> {
        wit::ssh::open_terminal(project, host_id, directory).map_err(error)
    }
    pub fn lsp_request(
        project: &ProjectRes,
        server: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<String, Error> {
        wit::language_servers::request(project, server, method, params).map_err(error)
    }
    pub fn plugin_api_call(
        project: &ProjectRes,
        api: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<String, Error> {
        wit::plugin_apis::call(project, api, method, params).map_err(error)
    }
    pub fn lsp_notify(project: &ProjectRes, server: &str, method: &str, params: Option<&str>) -> Result<(), Error> {
        wit::language_servers::notify(project, server, method, params).map_err(error)
    }
    pub fn lsp_definition(project: &ProjectRes, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        wit::language_servers::definition(
            project,
            path,
            wit::types::Position { line: at.line, character: at.character },
        )
        .map(|locs| locs.into_iter().map(|l| Location { path: l.path, range: range_from(l.range) }).collect())
        .map_err(error)
    }
    pub fn lsp_type_definition(project: &ProjectRes, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        wit::language_servers::type_definition(
            project,
            path,
            wit::types::Position { line: at.line, character: at.character },
        )
        .map(|locs| locs.into_iter().map(|l| Location { path: l.path, range: range_from(l.range) }).collect())
        .map_err(error)
    }
    pub fn lsp_implementations(project: &ProjectRes, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        wit::language_servers::implementations(
            project,
            path,
            wit::types::Position { line: at.line, character: at.character },
        )
        .map(|locs| locs.into_iter().map(|l| Location { path: l.path, range: range_from(l.range) }).collect())
        .map_err(error)
    }
    pub fn lsp_references(project: &ProjectRes, path: &str, at: Position, limit: u32) -> Result<Vec<Location>, Error> {
        wit::language_servers::references(
            project,
            path,
            wit::types::Position { line: at.line, character: at.character },
            limit,
        )
        .map(|locs| locs.into_iter().map(|l| Location { path: l.path, range: range_from(l.range) }).collect())
        .map_err(error)
    }
    pub fn lsp_hover_info(project: &ProjectRes, path: &str, at: Position) -> Result<Option<String>, Error> {
        wit::language_servers::hover_info(
            project,
            path,
            wit::types::Position { line: at.line, character: at.character },
        )
        .map_err(error)
    }
    pub fn lsp_document_symbols(project: &ProjectRes, path: &str) -> Result<Vec<SymbolInfo>, Error> {
        wit::language_servers::document_symbols(project, path)
            .map(|syms| {
                syms.into_iter()
                    .map(|s| SymbolInfo {
                        name: s.name,
                        kind: s.kind,
                        container: s.container,
                        location: Location { path: s.location.path, range: range_from(s.location.range) },
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn build_dependencies(project: &ProjectRes, module: Option<&str>) -> Result<Vec<DependencyNode>, Error> {
        use wit::build::DependencyStatus as S;
        wit::build::dependencies(project, module)
            .map(|nodes| {
                nodes
                    .into_iter()
                    .map(|n| DependencyNode {
                        group: n.group,
                        artifact: n.artifact,
                        version: n.version,
                        scope: n.scope,
                        status: match n.status {
                            S::Resolved => DependencyStatus::Resolved,
                            S::OmittedForConflict => DependencyStatus::OmittedForConflict,
                            S::OmittedForDuplicate => DependencyStatus::OmittedForDuplicate,
                            S::VersionManaged => DependencyStatus::VersionManaged,
                        },
                        requested_version: n.requested_version,
                        parent: n.parent,
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn build_sdks(project: &ProjectRes, kind: Option<&str>) -> Result<Vec<SdkInfo>, Error> {
        wit::build::sdks(project, kind)
            .map(|sdks| {
                sdks.into_iter()
                    .map(|s| SdkInfo {
                        kind: s.kind,
                        name: s.name,
                        path: s.path,
                        version: s.version,
                        source: s.source,
                        home: s.home,
                        active: s.active,
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn set_project_structure(project: &ProjectRes, structure: &ProjectStructure) -> Result<(), Error> {
        use wit::project_structure as ps;
        let structure = ps::Structure {
            source_roots: structure.source_roots.clone(),
            test_roots: structure.test_roots.clone(),
            resource_roots: structure.resource_roots.clone(),
            test_resource_roots: structure.test_resource_roots.clone(),
            excluded: structure.excluded.clone(),
            libraries: structure
                .libraries
                .iter()
                .map(|l| ps::Library {
                    name: l.name.clone(),
                    classes: l.classes.clone(),
                    sources: l.sources.clone(),
                    javadocs: l.javadocs.clone(),
                    scope: l.scope.clone(),
                })
                .collect(),
            modules: structure
                .modules
                .iter()
                .map(|m| ps::ModuleSettings {
                    path: m.path.clone(),
                    jdk: m.jdk.clone(),
                    language_level: m.language_level.clone(),
                    dependencies: m
                        .dependencies
                        .iter()
                        .map(|d| ps::ModuleDependency {
                            kind: d.kind.clone(),
                            target: d.target.clone(),
                            scope: d.scope.clone(),
                            exported: d.exported,
                        })
                        .collect(),
                })
                .collect(),
        };
        wit::project_structure::set(project, &structure).map_err(error)
    }
    pub fn set_script_libraries(project: &ProjectRes, libraries: &ScriptLibraries) -> Result<(), Error> {
        let libraries = wit::project_structure::ScriptLibraries {
            files: libraries.files.clone(),
            lib: libraries.lib.clone(),
            shared_globals: libraries.shared_globals,
        };
        wit::project_structure::set_script_libraries(project, &libraries).map_err(error)
    }
    pub fn build_artifacts(project: &ProjectRes) -> Result<Vec<ArtifactInfo>, Error> {
        use wit::build::{ArtifactKind as K, ArtifactOrigin as O};
        wit::build::artifacts(project)
            .map(|artifacts| {
                artifacts
                    .into_iter()
                    .map(|a| ArtifactInfo {
                        id: a.id,
                        origin: match a.origin {
                            O::BuildModel => ArtifactOrigin::BuildModel,
                            O::ProjectStructure => ArtifactOrigin::ProjectStructure,
                        },
                        tool: a.tool,
                        name: a.name,
                        kind: match a.kind {
                            K::Jar => ArtifactKind::Jar,
                            K::War => ArtifactKind::War,
                            K::WarExploded => ArtifactKind::WarExploded,
                        },
                        module: a.module,
                        output_directory: a.output_directory,
                        main_class: a.main_class,
                        include_libraries: a.include_libraries,
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn build_maven_projects(project: &ProjectRes) -> Result<Vec<MavenProjectInfo>, Error> {
        wit::build::maven_projects(project)
            .map(|projects| {
                projects
                    .into_iter()
                    .map(|p| MavenProjectInfo {
                        pom: p.pom,
                        dir: p.dir,
                        group_id: p.group_id,
                        artifact_id: p.artifact_id,
                        version: p.version,
                        packaging: p.packaging,
                        display_name: p.display_name,
                        parent: p.parent,
                        modules: p.modules,
                        aggregated: p.aggregated,
                        plugins: p
                            .plugins
                            .into_iter()
                            .map(|pl| MavenPluginInfo {
                                group_id: pl.group_id,
                                artifact_id: pl.artifact_id,
                                version: pl.version,
                                prefix: pl.prefix,
                                goals: pl.goals,
                            })
                            .collect(),
                        profiles: p.profiles,
                        synced: p.synced,
                        stale: p.stale,
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn build_maven_dependencies(project: &ProjectRes, pom: &str) -> Result<Vec<MavenDependencyNode>, Error> {
        use wit::build::DependencyStatus as S;
        wit::build::maven_dependencies(project, pom)
            .map(|nodes| {
                nodes
                    .into_iter()
                    .map(|n| MavenDependencyNode {
                        group: n.group,
                        artifact: n.artifact,
                        version: n.version,
                        kind: n.kind,
                        classifier: n.classifier,
                        scope: n.scope,
                        optional: n.optional,
                        status: match n.status {
                            S::Resolved => DependencyStatus::Resolved,
                            S::OmittedForConflict => DependencyStatus::OmittedForConflict,
                            S::OmittedForDuplicate => DependencyStatus::OmittedForDuplicate,
                            S::VersionManaged => DependencyStatus::VersionManaged,
                        },
                        requested_version: n.requested_version,
                        size_bytes: n.size_bytes,
                        parent: n.parent,
                    })
                    .collect()
            })
            .map_err(error)
    }
    pub fn reload_maven() -> Result<(), Error> {
        wit::build::reload_maven().map_err(error)
    }
    pub fn run_maven(request: &MavenRunRequest) -> Result<(), Error> {
        wit::build::run_maven(&wit::build::MavenRunRequest {
            pom: request.pom.clone(),
            goals: request.goals.clone(),
            debug: request.debug,
            name: request.name.clone(),
            save_configuration: request.save_configuration,
        })
        .map_err(error)
    }
    pub fn mcp_tools_changed() {
        wit::mcp::tools_changed()
    }

    pub fn mcp_stdio_command() -> Option<Vec<String>> {
        wit::mcp::stdio_command()
    }

    pub fn register_run_target(project: &ProjectRes, target: &crate::PluginRunTarget) -> Result<(), Error> {
        wit::run_targets::register(
            project,
            &wit::run_targets::RunTarget {
                id: target.id.clone(),
                name: target.name.clone(),
                program: target.program.clone(),
                args: target.args.clone(),
                workdir_args: target.workdir_args.clone(),
                container_root: target.container_root.clone(),
                commands: target.commands.clone(),
            },
        )
        .map_err(error)
    }
    pub fn register_run_target_with_overrides(
        project: &ProjectRes,
        target: &crate::PluginRunTargetWithOverrides,
    ) -> Result<(), Error> {
        wit::run_targets::register_with_overrides(
            project,
            &wit::run_targets::RunTargetWithOverrides {
                id: target.id.clone(),
                name: target.name.clone(),
                program: target.program.clone(),
                args: target.args.clone(),
                workdir_args: target.workdir_args.clone(),
                container_root: target.container_root.clone(),
                commands: target
                    .commands
                    .iter()
                    .map(|c| wit::run_targets::CommandOverride {
                        name: c.name.clone(),
                        args: c.args.clone(),
                        workdir_args: c.workdir_args.clone(),
                    })
                    .collect(),
            },
        )
        .map_err(error)
    }
    pub fn unregister_run_target(project: &ProjectRes, id: &str) {
        wit::run_targets::unregister(project, id);
    }
    pub fn start_run(config: &str, args: &[String], debug: bool) -> Result<String, Error> {
        wit::run::start(config, args, debug).map_err(error)
    }
    pub fn start_run_with_options(
        config: &str,
        args: &[String],
        options: &crate::RunStartOptions,
    ) -> Result<String, Error> {
        let mode = options.output_mode.map(|m| match m {
            crate::OutputMode::Pipes => wit::run::OutputMode::Pipes,
            crate::OutputMode::Pty => wit::run::OutputMode::Pty,
        });
        wit::run::start_with_options(config, args, wit::run::StartOptions { debug: options.debug, output_mode: mode })
            .map_err(error)
    }
    pub fn stop_run(id: &str) -> Result<(), Error> {
        wit::run::stop(id).map_err(error)
    }
    pub fn upsert_run_configuration(draft: &crate::RunConfigDraft) -> Result<String, Error> {
        wit::run::upsert_configuration(&wit::run::RunConfigDraft {
            id: draft.id.clone(),
            type_id: draft.type_id.clone(),
            name: draft.name.clone(),
            command: draft.command.clone(),
            args: draft.args.clone(),
            cwd: draft.cwd.clone(),
            env: draft.env.clone(),
            params: draft.params.clone(),
            allow_parallel: draft.allow_parallel,
        })
        .map_err(error)
    }
    pub fn open_edit_configurations(config_id: Option<&str>) -> Result<(), Error> {
        wit::run::open_edit_configurations(config_id).map_err(error)
    }
    pub fn refresh_run_configurations(project: Option<&ProjectRes>) -> Result<(), Error> {
        wit::run::refresh_configurations(project).map_err(error)
    }
    pub fn open_terminal_session(key: &str, title: &str, cmd: &super::Command) -> Result<String, Error> {
        wit::views::open_terminal_session(
            key,
            title,
            &wit::process::Command { program: cmd.program.clone(), args: cmd.args.clone(), env: cmd.env.clone() },
        )
        .map_err(error)
    }
    pub fn open_terminal_session_in(key: &str, title: &str, cmd: &super::Command, cwd: &str) -> Result<String, Error> {
        wit::views::open_terminal_session_in(
            key,
            title,
            &wit::process::Command { program: cmd.program.clone(), args: cmd.args.clone(), env: cmd.env.clone() },
            cwd,
        )
        .map_err(error)
    }
    pub fn write_terminal(key: &str, text: &str) -> Result<(), Error> {
        wit::views::write_terminal(key, text).map_err(error)
    }
    pub fn open_content_tab(tab: &crate::ContentTab) -> Result<(), Error> {
        wit::views::open_content_tab(&content_tab_to(tab)).map_err(error)
    }
    pub fn reply_content_tab(request: &str, reply: &crate::ContentTabReply) -> Result<(), Error> {
        wit::views::reply_content_tab(request, &content_tab_reply_to(reply)).map_err(error)
    }
    fn review_to(review: &crate::DiffReview) -> wit::views::DiffReview {
        wit::views::DiffReview {
            can_comment: review.can_comment,
            threads: review
                .threads
                .iter()
                .map(|t| wit::views::ReviewThread {
                    id: t.id.clone(),
                    start: t.start,
                    end: t.end,
                    side: match t.side {
                        crate::ReviewSide::Left => wit::views::ReviewSide::Left,
                        crate::ReviewSide::Right => wit::views::ReviewSide::Right,
                    },
                    resolved: t.resolved,
                    can_reply: t.can_reply,
                    can_resolve: t.can_resolve,
                    comments: t
                        .comments
                        .iter()
                        .map(|c| wit::views::ReviewComment {
                            author: c.author.clone(),
                            body: c.body.clone(),
                            date: c.date.clone(),
                        })
                        .collect(),
                })
                .collect(),
        }
    }
    pub fn open_review_diff(
        diff: &crate::FileDiff,
        key: &str,
        path: &str,
        review: &crate::DiffReview,
    ) -> Result<(), Error> {
        wit::views::open_review_diff(&file_diff_to(diff), key, path, &review_to(review)).map_err(error)
    }
    pub fn open_review_diff_at(
        diff: &crate::FileDiff,
        key: &str,
        path: &str,
        review: &crate::DiffReview,
        line: u32,
        side: crate::ReviewSide,
    ) -> Result<(), Error> {
        let side = match side {
            crate::ReviewSide::Left => wit::views::ReviewSide::Left,
            crate::ReviewSide::Right => wit::views::ReviewSide::Right,
        };
        wit::views::open_review_diff_at(&file_diff_to(diff), key, path, &review_to(review), line, side).map_err(error)
    }
    pub fn reply_diff_review(request: &str, reply: Result<&crate::DiffReview, &str>) -> Result<(), Error> {
        wit::views::reply_diff_review(request, reply.map(review_to).as_ref().map_err(|s| *s)).map_err(error)
    }
    pub fn open_diff(diff: &crate::ContentDiff, file_name: Option<&str>) -> Result<(), Error> {
        wit::views::open_diff(&content_diff_to(diff), file_name).map_err(error)
    }
    pub fn open_file_diff(diff: &crate::FileDiff, file_name: Option<&str>) -> Result<(), Error> {
        wit::views::open_file_diff(&file_diff_to(diff), file_name).map_err(error)
    }
    pub fn open_file_diff_at(
        diff: &crate::FileDiff,
        file_name: Option<&str>,
        line: u32,
        side: crate::ReviewSide,
    ) -> Result<(), Error> {
        let side = match side {
            crate::ReviewSide::Left => wit::views::ReviewSide::Left,
            crate::ReviewSide::Right => wit::views::ReviewSide::Right,
        };
        wit::views::open_file_diff_at(&file_diff_to(diff), file_name, line, side).map_err(error)
    }

    fn revision_comparison_to(comparison: &RevisionComparison) -> wit::views::RevisionComparison {
        wit::views::RevisionComparison {
            repository: comparison.repository.clone(),
            left: comparison.left.clone(),
            right: comparison.right.clone(),
            left_label: comparison.left_label.clone(),
            right_label: comparison.right_label.clone(),
        }
    }

    pub fn open_revision_comparison(comparison: &RevisionComparison) -> Result<(), Error> {
        wit::views::open_revision_comparison(&revision_comparison_to(comparison)).map_err(error)
    }

    pub fn open_terminal(title: &str, program: &str, args: &[String]) -> Result<(), Error> {
        wit::views::open_terminal(title, program, args).map_err(error)
    }

    pub fn open_log_tab(key: &str, title: &str, log: &crate::details::ProcessLog) -> Result<(), Error> {
        use wit::detail_types::{LogToggle, ProcessLog};
        let toggles =
            log.toggles.iter().map(|t| LogToggle { id: t.id.clone(), label: t.label.clone(), args: t.args.clone() });
        let log = ProcessLog { program: log.program.clone(), args: log.args.clone(), toggles: toggles.collect() };
        wit::views::open_log_tab(key, title, &log).map_err(error)
    }

    pub fn open_location(path: &str, line: u32, column: u32) -> Result<(), Error> {
        wit::views::open_location(path, line, column).map_err(error)
    }

    fn tab_badge_to(badge: crate::views::TabBadge) -> wit::views::TabBadge {
        match badge {
            crate::views::TabBadge::None => wit::views::TabBadge::None,
            crate::views::TabBadge::Neutral => wit::views::TabBadge::Neutral,
            crate::views::TabBadge::Accent => wit::views::TabBadge::Accent,
            crate::views::TabBadge::Warning => wit::views::TabBadge::Warning,
            crate::views::TabBadge::Danger => wit::views::TabBadge::Danger,
            crate::views::TabBadge::Success => wit::views::TabBadge::Success,
        }
    }

    fn tab_placement_to(placement: crate::views::TabPlacement) -> wit::views::TabPlacement {
        match placement {
            crate::views::TabPlacement::Active => wit::views::TabPlacement::Active,
            crate::views::TabPlacement::SplitLeft => wit::views::TabPlacement::SplitLeft,
            crate::views::TabPlacement::SplitRight => wit::views::TabPlacement::SplitRight,
            crate::views::TabPlacement::SplitBottom => wit::views::TabPlacement::SplitBottom,
            crate::views::TabPlacement::BesideLeft => wit::views::TabPlacement::BesideLeft,
            crate::views::TabPlacement::BesideRight => wit::views::TabPlacement::BesideRight,
            crate::views::TabPlacement::BesideBottom => wit::views::TabPlacement::BesideBottom,
        }
    }

    pub fn open_web_tab(tab: &crate::views::WebTab) -> Result<(), Error> {
        let tab = wit::views::WebTab {
            tab_id: tab.tab_id.clone(),
            key: tab.key.clone(),
            title: tab.title.clone(),
            icon: tab.icon.clone(),
            icon_data: tab.icon_data.clone(),
            params: tab.params.clone(),
            badge: tab.badge.map(tab_badge_to),
            badge_tooltip: tab.badge_tooltip.clone(),
            focus: tab.focus,
            placement: tab_placement_to(tab.placement),
        };
        wit::views::open_web_tab(&tab).map_err(error)
    }

    pub fn update_web_tab(tab_id: &str, key: &str, patch: &crate::views::WebTabPatch) -> Result<(), Error> {
        let patch = wit::views::WebTabPatch {
            title: patch.title.clone(),
            icon: patch.icon.clone(),
            icon_data: patch.icon_data.clone(),
            params: patch.params.clone(),
            badge: patch.badge.map(tab_badge_to),
            badge_tooltip: patch.badge_tooltip.clone(),
        };
        wit::views::update_web_tab(tab_id, key, &patch).map_err(error)
    }

    pub fn set_web_tab_badge(
        tab_id: &str,
        key: &str,
        tone: crate::views::TabBadge,
        text: Option<&str>,
        tooltip: Option<&str>,
    ) -> Result<(), Error> {
        wit::views::set_web_tab_badge(tab_id, key, tab_badge_to(tone), text, tooltip).map_err(error)
    }

    pub fn close_web_tab(tab_id: &str, key: &str) -> Result<(), Error> {
        wit::views::close_web_tab(tab_id, key).map_err(error)
    }

    pub fn post_tab_message(tab_id: &str, key: &str, message: &str) -> Result<(), Error> {
        wit::views::post_tab_message(tab_id, key, message).map_err(error)
    }

    pub fn setting(key: &str) -> Option<String> {
        wit::settings::get(key)
    }

    pub fn open_settings(page: Option<&str>) -> Result<(), Error> {
        wit::settings::open(page).map_err(error)
    }

    pub fn open_permissions() -> Result<(), Error> {
        wit::settings::open_permissions().map_err(error)
    }

    pub fn extension_contributions(point: &str) -> Result<Vec<crate::Contribution>, Error> {
        let list = wit::extensions::contributions(point).map_err(error)?;
        Ok(list.into_iter().map(|c| crate::Contribution { plugin: c.plugin, data: c.data }).collect())
    }

    pub fn fork_agent_session(agent: &str, session_id: &str, cwd: &str) -> Result<String, Error> {
        wit::agents::fork_session(agent, session_id, cwd).map_err(error)
    }
    pub fn start_agent_task(task: &NewTask) -> Result<String, Error> {
        wit::agents::start_task(&wit::agents::NewTask {
            provider: task.provider.clone(),
            prompt: task.prompt.clone(),
            fork: task
                .fork
                .as_ref()
                .map(|f| wit::agents::RecordedSession { session_id: f.session_id.clone(), cwd: f.cwd.clone() }),
        })
        .map_err(error)
    }
    pub fn agent_usage_limits(provider: &str) -> Result<Vec<AgentUsageLimit>, Error> {
        let list = wit::agents::usage_limits(provider).map_err(error)?;
        Ok(list
            .into_iter()
            .map(|l| AgentUsageLimit { window: l.window, used_percent: l.used_percent, resets_ms: l.resets_ms })
            .collect())
    }

    fn program_status(status: wit::process::ProgramStatus) -> ProgramState {
        use wit::process::ProgramStatus;
        match status {
            ProgramStatus::Ready => ProgramState::Ready,
            ProgramStatus::NotGranted => ProgramState::NotGranted,
            ProgramStatus::NotApproved => ProgramState::NotApproved,
            ProgramStatus::Changed => ProgramState::Changed,
        }
    }

    pub fn program_state(program: &str, cwd: Option<&ProjectRes>) -> Result<ProgramState, Error> {
        wit::process::program_state(program, cwd).map(program_status).map_err(error)
    }

    pub fn approve_program(program: &str) -> Result<ProgramState, Error> {
        wit::process::approve_program(program).map(program_status).map_err(error)
    }

    pub fn run_process(
        program: &str,
        args: &[String],
        cwd: Option<&ProjectRes>,
        stdin: Option<&str>,
    ) -> Result<ProcessOutput, Error> {
        wit::process::run(program, args, cwd, stdin)
            .map(|o| ProcessOutput { status: o.status, stdout: o.stdout, stderr: o.stderr })
            .map_err(error)
    }

    pub type ChildRes = wit::process::Child;

    pub fn run_command(
        cmd: &crate::host::Command,
        cwd: Option<&ProjectRes>,
        stdin: Option<&str>,
    ) -> Result<ProcessOutput, Error> {
        let c = wit::process::Command { program: cmd.program.clone(), args: cmd.args.clone(), env: cmd.env.clone() };
        wit::process::run_command(&c, cwd, stdin)
            .map(|o| ProcessOutput { status: o.status, stdout: o.stdout, stderr: o.stderr })
            .map_err(error)
    }

    pub fn start(cmd: &crate::host::Command, cwd: Option<&ProjectRes>) -> Result<ChildRes, Error> {
        let c = wit::process::Command { program: cmd.program.clone(), args: cmd.args.clone(), env: cmd.env.clone() };
        wit::process::start(&c, cwd).map_err(error)
    }

    pub fn run_captured(
        cmd: &crate::host::Command,
        cwd: Option<&ProjectRes>,
        stdin: Option<&str>,
        options: Option<crate::host::ProcessOptions>,
    ) -> Result<ProcessOutput, Error> {
        let c = wit::process::Command { program: cmd.program.clone(), args: cmd.args.clone(), env: cmd.env.clone() };
        let opts = options.map(|o| wit::process::ProcessOptions {
            max_output_bytes: o.max_output_bytes,
            buffer_bytes: o.buffer_bytes,
        });
        wit::process::run_captured(&c, cwd, stdin, opts)
            .map(|o| ProcessOutput { status: o.status, stdout: o.stdout, stderr: o.stderr })
            .map_err(error)
    }

    pub fn start_stream(
        cmd: &crate::host::Command,
        cwd: Option<&ProjectRes>,
        options: Option<crate::host::ProcessOptions>,
    ) -> Result<ChildRes, Error> {
        let c = wit::process::Command { program: cmd.program.clone(), args: cmd.args.clone(), env: cmd.env.clone() };
        let opts = options.map(|o| wit::process::ProcessOptions {
            max_output_bytes: o.max_output_bytes,
            buffer_bytes: o.buffer_bytes,
        });
        wit::process::start_stream(&c, cwd, opts).map_err(error)
    }

    pub fn child_poll(child: &ChildRes, max: u32) -> Result<crate::host::Chunk, Error> {
        child.poll(max).map(chunk_in).map_err(error)
    }

    pub fn child_write(child: &ChildRes, text: &str) -> Result<(), Error> {
        child.write(text).map_err(error)
    }

    pub fn child_close_stdin(child: &ChildRes) -> Result<(), Error> {
        child.close_stdin().map_err(error)
    }

    pub fn child_kill(child: &ChildRes) -> Result<(), Error> {
        child.kill().map_err(error)
    }

    pub fn child_wait(child: &ChildRes, timeout_ms: u32) -> Result<crate::host::Chunk, Error> {
        child.wait(timeout_ms).map(chunk_in).map_err(error)
    }

    fn chunk_in(c: wit::process::Chunk) -> crate::host::Chunk {
        crate::host::Chunk { stdout: c.stdout, stderr: c.stderr, status: c.status }
    }

    pub fn range_from(r: wit::types::Range) -> Range {
        range_in(r)
    }

    pub fn range_to(r: Range) -> wit::types::Range {
        range_out(r)
    }

    pub fn event(e: wit::events::Event) -> Event {
        use wit::events::Event as E;
        match e {
            E::FileOpened(p) => Event::FileOpened(p),
            E::FileSaved(p) => Event::FileSaved(p),
            E::EditorFocused(p) => Event::EditorFocused(p),
            E::VcsChanged(p) => Event::VcsChanged(p),
            E::Scheduled => Event::Scheduled,
            E::ActionPerformed(a) => Event::ActionPerformed(ActionPerformed {
                action: a.action,
                title: a.title,
                source: ActionSource::parse(&a.source),
                shortcut: a.shortcut,
            }),
            E::Other(x) => Event::from_other(x.kind, x.data),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
use crate::mock::current as imp;

/// Where a command or event batch comes from: the window's project and
/// focused editor.
pub struct Invocation<'a> {
    inner: imp::InvocationRef<'a>,
}

impl<'a> Invocation<'a> {
    #[doc(hidden)]
    pub fn __new(inner: imp::InvocationRef<'a>) -> Self {
        Self { inner }
    }

    /// The window's project.
    pub fn project(&self) -> Option<Project> {
        imp::invocation_project(self.inner).map(|inner| Project { inner })
    }

    /// The window's focused editor.
    pub fn editor(&self) -> Option<TextEditor> {
        imp::invocation_editor(self.inner).map(|inner| TextEditor { inner })
    }

    /// The files and folders the command was run on, as absolute paths. Empty when it was not
    /// run on any, or when the menu was for a tab without a file (a virtual document).
    pub fn selected_paths(&self) -> Vec<String> {
        imp::invocation_selected_paths(self.inner)
    }

    /// The click-time repository and branch selection of a Git menu command (API 1.21).
    /// Requires `vcs.read`. Commands invoked from other surfaces have no Git action context;
    /// for `git.log.context`, `repositories` holds the selected commits' roots and `branch` is `None`.
    pub fn git_action_context(&self) -> Option<GitActionContext> {
        imp::invocation_git_action_context(self.inner)
    }

    /// The selected Git commits of a `git.log.context` command, in display order (newest first; API 1.26).
    /// Requires `vcs.read`. Empty for other surfaces or when `vcs.read` is not granted.
    pub fn git_action_commits(&self) -> Vec<GitActionCommit> {
        imp::invocation_git_action_commits(self.inner)
    }
}

/// A project open in the IDE.
pub struct Project {
    inner: imp::ProjectRes,
}

impl Project {
    /// The project of a call that only lends its handle: the export's glue releases it.
    #[cfg(target_arch = "wasm32")]
    #[doc(hidden)]
    pub fn __borrowed(project: &imp::ProjectRes) -> std::mem::ManuallyDrop<Self> {
        // SAFETY: the handle outlives the call, and this copy never drops it.
        std::mem::ManuallyDrop::new(Self { inner: unsafe { imp::ProjectRes::from_handle(project.handle()) } })
    }

    /// Creates/replaces only this plugin's source. Requires database.sources and trust.
    pub fn upsert_data_source(&self, source: &PluginDataSource) -> Result<(), Error> {
        imp::database_upsert(&self.inner, source)
    }
    /// Removes an owned source and its credentials; other ids are not-found.
    pub fn remove_data_source(&self, id: &str) -> Result<(), Error> {
        imp::database_remove(&self.inner, id)
    }
    /// Read the schema of an already connected project table, including user sources (API 1.20).
    /// Requires database.schema and project trust; never returns rows or credentials.
    pub fn database_table_schema(&self, table: &DatabaseTableRef) -> Result<DatabaseTableSchema, Error> {
        imp::database_table_schema(&self.inner, table)
    }
    /// Lists non-secret identities of already connected project sources (API 1.21).
    /// Requires database.schema and project trust; never connects sources or returns credentials.
    pub fn connected_data_sources(&self) -> Result<Vec<ConnectedDataSource>, Error> {
        imp::database_connected_sources(&self.inner)
    }
    /// Lists schemas of an already connected project source (API 1.21).
    /// Requires database.schema and project trust; never connects sources or returns credentials.
    pub fn database_schemas(&self, source_id: &str) -> Result<Vec<String>, Error> {
        imp::database_list_schemas(&self.inner, source_id)
    }
    /// Lists tables and views inside a schema of an already connected project source (API 1.21).
    /// Requires database.schema and project trust; never connects sources or returns credentials.
    pub fn database_tables(&self, source_id: &str, schema: &str) -> Result<Vec<DatabaseTableSummary>, Error> {
        imp::database_list_tables(&self.inner, source_id, schema)
    }
    /// Executes SQL against an already connected project source (API 1.21).
    /// Requires the separate high-risk database.query grant and project trust; never connects implicitly.
    pub fn database_execute_query(
        &self,
        source_id: &str,
        sql: &str,
        max_rows: Option<u32>,
    ) -> Result<DatabaseQueryResult, Error> {
        imp::database_execute_query(&self.inner, source_id, sql, max_rows)
    }
    /// Lists only this plugin's private source ids.
    pub fn data_sources(&self) -> Result<Vec<String>, Error> {
        imp::database_sources(&self.inner)
    }

    /// Returns the monotonic generation of this project workspace (API 1.18).
    /// Incremented whenever the project's filesystem or structure changes.
    pub fn generation(&self) -> Result<u64, Error> {
        imp::project_generation(&self.inner)
    }
    /// Writes directly to the Database secure store, without a read API.
    pub fn set_data_source_credential(&self, id: &str, password: &str) -> Result<(), Error> {
        imp::database_credential(&self.inner, id, password)
    }
    /// Normal Database connection/introspection in this project's invoking command/event window.
    pub fn connect_data_source(&self, id: &str) -> Result<(), Error> {
        imp::database_connect(&self.inner, id)
    }
    /// Opens the IDE's native Query Console for `source_id` in the invoking window (API 1.21).
    pub fn database_open_console(&self, source_id: &str, sql: Option<&str>, schema: Option<&str>) -> Result<(), Error> {
        imp::database_open_console(&self.inner, source_id, sql, schema)
    }
    /// Opens the IDE's native table data grid for `table` in the invoking window (API 1.21).
    pub fn database_open_table_data(&self, table: &DatabaseTableRef) -> Result<(), Error> {
        imp::database_open_table_data(&self.inner, table)
    }

    /// Lists saved SSH configurations without credentials (`ssh.read`, trusted projects, API 1.28).
    pub fn ssh_hosts(&self) -> Result<Vec<SshHostInfo>, Error> {
        imp::ssh_list_hosts(&self.inner)
    }
    /// Uploads a local file atomically via SFTP (`ssh.sftp` + per-host approval, trusted projects, API 1.28).
    pub fn ssh_upload_file(&self, req: &SshUploadRequest) -> Result<SshTransferResult, Error> {
        imp::ssh_upload_file(&self.inner, req)
    }
    /// Downloads a remote file atomically via SFTP (`ssh.sftp` + per-host approval, trusted projects, API 1.28).
    pub fn ssh_download_file(&self, req: &SshDownloadRequest) -> Result<SshTransferResult, Error> {
        imp::ssh_download_file(&self.inner, req)
    }
    /// Inspects metadata of a remote path via SFTP (`ssh.sftp` + per-host approval, trusted projects, API 1.28).
    pub fn ssh_stat(&self, host_id: &str, remote_path: &str) -> Result<Option<SshRemoteEntry>, Error> {
        imp::ssh_stat(&self.inner, host_id, remote_path)
    }
    /// Lists entries of a remote directory via SFTP (`ssh.sftp` + per-host approval, trusted projects, API 1.28).
    pub fn ssh_list_dir(&self, host_id: &str, remote_path: &str) -> Result<Vec<SshRemoteEntry>, Error> {
        imp::ssh_list_dir(&self.inner, host_id, remote_path)
    }
    /// Creates a remote directory and missing parents via SFTP (`ssh.sftp` + per-host approval, trusted projects, API 1.28).
    pub fn ssh_mkdir(&self, host_id: &str, remote_path: &str) -> Result<(), Error> {
        imp::ssh_mkdir(&self.inner, host_id, remote_path)
    }
    /// Removes a remote file or directory via SFTP (`ssh.sftp` + per-host approval, trusted projects, API 1.28).
    pub fn ssh_remove(&self, host_id: &str, remote_path: &str) -> Result<(), Error> {
        imp::ssh_remove(&self.inner, host_id, remote_path)
    }
    /// Executes a command on a saved SSH host (`ssh.exec` + per-host approval, trusted projects, API 1.28).
    pub fn ssh_exec(&self, req: &SshExecRequest) -> Result<SshExecResult, Error> {
        imp::ssh_exec(&self.inner, req)
    }
    /// Opens the IDE's native SSH terminal tab for `host_id` (`ssh.read`, trusted projects, interactive window, API 1.28).
    pub fn ssh_open_terminal(&self, host_id: &str, directory: Option<&str>) -> Result<(), Error> {
        imp::ssh_open_terminal(&self.inner, host_id, directory)
    }

    /// Queries declaration targets at `at` through running language servers (`code.semantics`, API 1.21).
    pub fn lsp_definition(&self, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        imp::lsp_definition(&self.inner, path, at)
    }
    /// Queries type definition targets at `at` through running language servers (`code.semantics`, API 1.21).
    pub fn lsp_type_definition(&self, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        imp::lsp_type_definition(&self.inner, path, at)
    }
    /// Queries implementation targets at `at` through running language servers (`code.semantics`, API 1.21).
    pub fn lsp_implementations(&self, path: &str, at: Position) -> Result<Vec<Location>, Error> {
        imp::lsp_implementations(&self.inner, path, at)
    }
    /// Queries references at `at`, capped at `limit` (`code.semantics`, API 1.21).
    pub fn lsp_references(&self, path: &str, at: Position, limit: u32) -> Result<Vec<Location>, Error> {
        imp::lsp_references(&self.inner, path, at, limit)
    }
    /// Reads resolved hover/type signature Markdown at `at` (`code.semantics`, API 1.21).
    pub fn lsp_hover_info(&self, path: &str, at: Position) -> Result<Option<String>, Error> {
        imp::lsp_hover_info(&self.inner, path, at)
    }
    /// Reads document outline symbols for a project file or read-only `jdt://` URI (`code.semantics`, API 1.21).
    pub fn lsp_document_symbols(&self, path: &str) -> Result<Vec<SymbolInfo>, Error> {
        imp::lsp_document_symbols(&self.inner, path)
    }

    /// Sends `method` to the language server named `server` (its name in the language
    /// definition, e.g. `phoxite`) running for this project and returns the result as
    /// JSON (API 1.9). `params` is JSON. Requires `lsp:<server>` and a trusted project.
    ///
    /// Only the server's own methods pass (`phoxite/laravel/routes`); LSP's own
    /// (`textDocument/…`, `workspace/…`, `initialize`, `$/…`) are [`Error::Invalid`].
    /// [`Error::NotFound`] when the server is not running: the call never starts one.
    pub fn language_server_request(&self, server: &str, method: &str, params: Option<&str>) -> Result<String, Error> {
        imp::lsp_request(&self.inner, server, method, params)
    }
    /// The same for a notification: no answer is awaited.
    pub fn language_server_notify(&self, server: &str, method: &str, params: Option<&str>) -> Result<(), Error> {
        imp::lsp_notify(&self.inner, server, method, params)
    }

    /// Calls `method` of `api`, exposed by another plugin (API 1.27), and returns its answer as
    /// JSON. `params` is JSON. The API must be listed under `apis` in `[[depends]]` and granted
    /// by the user, else [`Error::Denied`]; the project must be trusted.
    ///
    /// [`Error::NotFound`] when the plugin is missing, switched off or cannot run, or has no such
    /// API, version or method: what a plugin with an optional dependency handles. The other
    /// plugin's own error is passed on.
    pub fn call_plugin_api(&self, api: &str, method: &str, params: Option<&str>) -> Result<String, Error> {
        imp::plugin_api_call(&self.inner, api, method, params)
    }

    /// The Maven / Gradle dependency graph of `module` (a Maven `groupId:artifactId` or a
    /// Gradle project path such as `:app`), or of every module with `None` (API 1.10), as
    /// the IDE last resolved it: no build tool runs. A flat list, each module a root; see
    /// [`DependencyNode`]. Gradle configurations appear once the Dependency Analyzer has
    /// read them. An unknown module is [`Error::NotFound`]. Requires `build.read` and a
    /// trusted project.
    pub fn build_dependencies(&self, module: Option<&str>) -> Result<Vec<DependencyNode>, Error> {
        imp::build_dependencies(&self.inner, module)
    }

    /// Installed interpreters, JDKs, or toolchains relevant to this project, optionally
    /// narrowed by `kind` (`jdk`, `maven`, `python`, `node`, `php`, `package-manager`,
    /// `rust`, `go`, `typescript`, `ruby`, `zig`, `dotnet`, `flutter`, `xcode`) (API 1.21).
    /// Requires `build.read` and a trusted project.
    pub fn sdks(&self, kind: Option<&str>) -> Result<Vec<SdkInfo>, Error> {
        imp::build_sdks(&self.inner, kind)
    }

    /// Replaces the Project Structure this plugin contributes to this project and applies it
    /// without a reopen (API 1.24): roots, excluded folders, libraries and module JDKs, merged
    /// under the user's own and never written to `.openidea/settings.toml`. An empty
    /// [`ProjectStructure`] clears it; it also goes when the plugin is disabled or uninstalled.
    /// A folder outside the project, a duplicate library, an unknown scope or JDK is
    /// [`Error::Invalid`]. Requires `project.structure` and a trusted project.
    pub fn set_structure(&self, structure: &ProjectStructure) -> Result<(), Error> {
        imp::set_project_structure(&self.inner, structure)
    }

    /// Replaces the script libraries this plugin gives this project's JavaScript and TypeScript
    /// code (API 1.26) and applies them to the running language server: `.d.ts` / `.js` files,
    /// the `lib` they are checked with, and whether files share one global scope. Trees with
    /// their own `tsconfig.json` / `jsconfig.json` are left alone. Several plugins' libraries are
    /// merged, and a later edit of a file is picked up without another call.
    ///
    /// They stay while the project is open, also when the idle plugin is unloaded; an empty
    /// [`ScriptLibraries`] clears them, and disabling or uninstalling the plugin does too. Set
    /// them again when a project opens. The files must be ones the plugin may read (its plugin
    /// or install directory, an `fs.read` grant, or this project with `project.read`). Requires
    /// `project.structure` and a trusted project.
    pub fn set_script_libraries(&self, libraries: &ScriptLibraries) -> Result<(), Error> {
        imp::set_script_libraries(&self.inner, libraries)
    }

    /// Project Structure › Artifacts definitions of this project (API 1.21).
    /// Requires `build.read` and a trusted project.
    pub fn artifacts(&self) -> Result<Vec<ArtifactInfo>, Error> {
        imp::build_artifacts(&self.inner)
    }

    /// Maven modules of this project, from its POMs and last sync (API 1.23).
    /// Requires `build.read` and a trusted project.
    pub fn maven_projects(&self) -> Result<Vec<MavenProjectInfo>, Error> {
        imp::build_maven_projects(&self.inner)
    }

    /// Full Maven dependency tree for `pom` (project-relative `pom.xml`), including
    /// classifier, type, optional flag, and local repository artifact size (API 1.23).
    /// Requires `build.read` and a trusted project.
    pub fn maven_dependencies(&self, pom: &str) -> Result<Vec<MavenDependencyNode>, Error> {
        imp::build_maven_dependencies(&self.inner, pom)
    }

    /// Find in Files with unsaved text, project excludes, cancellation and a 10,000 match cap.
    /// Requires project.read; locations use zero-based lines and UTF-16 columns.
    pub fn search_text(&self, query: &TextQuery, limit: u32) -> Result<TextSearch, Error> {
        imp::project_search_text(&self.inner, query, limit)
    }
    /// Trusted project history, newest first, at most 1000 commits. Requires vcs.read.
    pub fn vcs_log(&self, path: Option<&str>, limit: u32) -> Result<Vec<CommitInfo>, Error> {
        imp::vcs_log(&self.inner, path, limit)
    }
    /// Trusted project attribution including unsaved text. Requires vcs.read.
    pub fn vcs_blame(&self, path: &str) -> Result<Vec<BlameLine>, Error> {
        imp::vcs_blame(&self.inner, path)
    }
    /// Disk working tree versus HEAD or a revision, failing above 4 MiB. Requires vcs.read and trust.
    pub fn vcs_diff(&self, path: Option<&str>, against: Option<&str>) -> Result<Option<String>, Error> {
        imp::vcs_diff(&self.inner, path, against)
    }

    /// [`notify_with_actions`] in a window of this project only (API 1.5), also from
    /// scheduled or background work: the most recently focused one when it is open in
    /// several, and its buttons run there. Once the project has closed this is
    /// [`Error::NotFound`] and nothing is shown. Needs no capability.
    pub fn notify(
        &self,
        level: NotificationLevel,
        title: &str,
        body: &str,
        actions: &[NotificationAction],
    ) -> Result<(), Error> {
        imp::notify_project(&self.inner, level, title, body, actions)
    }

    /// Absolute path of the root. Needs `project.read`.
    pub fn root(&self) -> Result<String, Error> {
        imp::project_root(&self.inner)
    }

    /// Reads a UTF-8 file inside the project (absolute or root-relative);
    /// unsaved editor contents win. A missing path is `Error::NotFound`.
    /// Needs `project.read`.
    pub fn read_file(&self, path: &str) -> Result<String, Error> {
        imp::project_read(&self.inner, path)
    }

    /// Reads several UTF-8 files inside the project (API 1.27), in order, each
    /// as [`Self::read_file`] reads it: unsaved editor contents win and a
    /// missing, unreadable, refused or over-16-MiB path is `None`. At most 512
    /// paths and 16 MiB of text per call; a larger batch is `Error::Invalid`.
    /// Needs `project.read`.
    pub fn read_files(&self, paths: &[&str]) -> Result<Vec<Option<String>>, Error> {
        imp::project_read_files(&self.inner, paths)
    }

    /// Reads the bytes of a file inside the project (absolute or
    /// root-relative) — images, archives, fonts — at most 16 MiB, the file on
    /// disk. Paths leaving the root are rejected; a missing path is
    /// `Error::NotFound`. Needs `project.read`.
    pub fn read_bytes(&self, path: &str) -> Result<Vec<u8>, Error> {
        imp::project_read_bytes(&self.inner, path)
    }

    /// Versioned text of an explicitly named open document. This works from
    /// background events and requires `project.read` plus `editor.read`.
    pub fn document(&self, path: &str) -> Result<Document, Error> {
        imp::project_document(&self.inner, path)
    }

    /// Refresh line markers for one project-relative path or every file of a
    /// declared language in this trusted project. Works from timers too (API 1.24).
    pub fn refresh_line_markers(&self, path: Option<&str>) -> Result<(), Error> {
        imp::project_refresh_line_markers(&self.inner, path)
    }

    /// Refresh rendered documentation for one path or every open editor of a
    /// declared language in this trusted project (API 1.25). Works from timers too.
    pub fn refresh_rendered_docs(&self, path: Option<&str>) -> Result<(), Error> {
        imp::project_refresh_rendered_docs(&self.inner, path)
    }

    /// Invalidate cached editor tab titles for one project-relative file, or all
    /// matching open files in this project (API 1.26).
    pub fn refresh_tab_titles(&self, path: Option<&str>) -> Result<(), Error> {
        imp::project_refresh_tab_titles(&self.inner, path)
    }

    /// Ask for inlay hints again in one project-relative file or every open editor
    /// of a declared language in this trusted project (API 1.27). Works from timers
    /// and process or network events too, once their data is there.
    pub fn refresh_inlay_hints(&self, path: Option<&str>) -> Result<(), Error> {
        imp::project_refresh_inlay_hints(&self.inner, path)
    }

    /// Applies versioned edits to an explicitly named open document. Returns
    /// [`Error::Stale`] without writing when its version changed.
    pub fn apply_document_edits(&self, path: &str, version: u64, edits: &[TextEdit]) -> Result<u64, Error> {
        imp::project_apply_document_edits(&self.inner, path, version, edits)
    }

    /// Replaces the text of a file inside the project (absolute or
    /// root-relative), or creates it with the directories it needs, at most
    /// 16 MiB: in one step, keeping the file's encoding and BOM (a new file is
    /// UTF-8). An editor holding unsaved changes for the file makes it
    /// [`Error::Invalid`]. Needs `project.write`.
    pub fn write_file(&self, path: &str, text: &str) -> Result<(), Error> {
        imp::project_write(&self.inner, path, text)
    }

    /// Whether `path` names an existing file or directory inside the project
    /// — including hidden and ignored ones — without reading any content.
    /// Needs `project.read`.
    pub fn exists(&self, path: &str) -> Result<bool, Error> {
        imp::project_exists(&self.inner, path)
    }

    /// Metadata of an existing path inside the project; a missing path is
    /// `Error::NotFound`. Needs `project.read`.
    pub fn stat(&self, path: &str) -> Result<FileStat, Error> {
        imp::project_stat(&self.inner, path)
    }

    /// The repository containing the project (`None`: not under git). Needs `vcs.read`.
    pub fn vcs_status(&self) -> Result<Option<RepositoryStatus>, Error> {
        imp::vcs_status(&self.inner)
    }

    /// Configured remotes (`(name, fetch_url)`), in order. Needs `vcs.read`.
    pub fn vcs_remotes(&self) -> Result<Vec<(String, String)>, Error> {
        imp::vcs_remotes(&self.inner)
    }

    /// Mapped Git worktrees within or enclosing this project (API 1.16). Needs `vcs.read`.
    pub fn vcs_roots(&self) -> Result<Vec<String>, Error> {
        imp::vcs_roots(&self.inner)
    }

    /// The innermost mapped worktree for an existing file or directory in this project,
    /// or `None` outside Git (API 1.16). Needs `vcs.read` and a trusted project.
    pub fn vcs_repository_at(&self, path: &str) -> Result<Option<RepositoryInfo>, Error> {
        imp::vcs_repository_at(&self.inner, path)
    }

    /// Fetches all remotes. Needs `vcs.write`; long-running, so call it in a [`Task`].
    pub fn vcs_fetch(&self) -> Result<(), Error> {
        imp::vcs_fetch(&self.inner)
    }

    /// Marks the conflicted file at `path` (absolute or project-relative) resolved with its
    /// content on disk, as the built-in merge editor's Apply does: Git stages it, Subversion
    /// runs `svn resolve --accept working`. The Conflicts dialog and the Commit window then
    /// refresh, and the dialog comes back while the repository has other conflicts. A file
    /// outside the project or not in conflict is `Error::Invalid`. Call it after writing the
    /// merge result, typically from the editor a `[[contributes.mergeEditor]]` command opened
    /// (API 1.26). Needs `vcs.write` and a trusted project.
    pub fn vcs_mark_resolved(&self, path: &str) -> Result<(), Error> {
        imp::vcs_mark_resolved(&self.inner, path)
    }

    /// Project files whose root-relative path matches `glob` (`**/*Mapper.xml`),
    /// at most `limit`, as absolute paths; ignored files are skipped. Needs `project.read`.
    pub fn find_files(&self, glob: &str, limit: u32) -> Result<Vec<String>, Error> {
        imp::project_find(&self.inner, glob, limit)
    }

    /// Fuzzy search of this project's current in-memory index. Needs `project.read`.
    /// Never waits for LSP or reads file contents. Only paths inside this project's
    /// root are returned, including when the index has external content roots.
    /// Search honours the current call's cancellation and deadline. Empty queries return no symbols;
    /// queries over 256 UTF-8 bytes are invalid and limits are capped at 1000.
    /// Results may be incomplete during indexing or lag unsaved edits. A closed
    /// project returns `Error::NotFound`. Locations use UTF-16 columns.
    pub fn symbols(&self, query: &str, limit: u32) -> Result<Vec<SymbolInfo>, Error> {
        imp::project_symbols(&self.inner, query, limit)
    }

    /// Runs the approved `process:<program>` in this project's root.
    pub fn run_process(&self, program: &str, args: &[String], stdin: Option<&str>) -> Result<ProcessOutput, Error> {
        imp::run_process(program, args, Some(&self.inner), stdin)
    }
}

#[cfg(target_arch = "wasm32")]
#[doc(hidden)]
pub use imp::__draft_in;

/// The commit being prepared in the window the command or event came from:
/// the included files and changed blocks only, as Commit would commit them
/// (unsaved editors of those files are saved first). `None` when the window's
/// project has no repository. Only from a command or event of a window, in a
/// trusted project. Needs `vcs.read`.
pub fn pending_commit() -> Result<Option<CommitDraft>, Error> {
    imp::pending_commit()
}

/// Replaces the commit message of that window, only while its draft is still
/// at `revision` ([`CommitDraft::revision`]); [`Error::Stale`] when the user
/// changed the message or the included changes meanwhile, and nothing changes.
/// Needs `vcs.write`.
pub fn set_commit_message(revision: u64, message: &str) -> Result<(), Error> {
    imp::set_commit_message(revision, message)
}

/// Replaces the plugin's diagnostics for `path` (absolute, in an open
/// project); an empty slice clears them. Needs `project.read`.
pub fn publish_diagnostics(path: &str, items: &[Diagnostic]) -> Result<(), Error> {
    imp::publish_diagnostics(path, items)
}

/// HTTPS with `net:<host>`; unencrypted HTTP with `net.http:<host>`
/// (loopback HTTP retains `net:<host>`). `{{secret:<name>}}` in a header is filled in by the IDE (needs
/// `secrets`). `Error::Cancelled` when the call was superseded.
pub fn fetch(request: &HttpRequest) -> Result<HttpResponse, Error> {
    imp::fetch(request)
}

/// As [`fetch`], with [`HttpOptions`] (API 1.28).
///
/// ```no_run
/// # use openidea_plugin::{host, HttpOptions, HttpRequest};
/// let request = HttpRequest::get("https://example.com/api/items");
/// let response = host::fetch_with_options(&request, &HttpOptions::default().follow_redirects(false))?;
/// if (300..400).contains(&response.status) {
///     // The redirect itself: its destination was not contacted.
/// }
/// # Ok::<(), openidea_plugin::Error>(())
/// ```
pub fn fetch_with_options(request: &HttpRequest, options: &HttpOptions) -> Result<HttpResponse, Error> {
    imp::fetch_with_options(request, options)
}

/// As [`fetch`], with the same grants, secrets and redirects, but returns as
/// soon as the response headers arrive; the body is then read as it comes in
/// with [`ResponseStream::read`], or as server-sent events with
/// [`ResponseStream::events`] (API 1.19). `timeout_ms` bounds only the wait for
/// the headers. At most eight streams may be open at once.
pub fn fetch_stream(request: &HttpRequest) -> Result<ResponseStream, Error> {
    imp::fetch_stream(request).map(|inner| ResponseStream { inner })
}

/// As [`fetch_stream`], with [`HttpOptions`] (API 1.28).
pub fn fetch_stream_with_options(request: &HttpRequest, options: &HttpOptions) -> Result<ResponseStream, Error> {
    imp::fetch_stream_with_options(request, options).map(|inner| ResponseStream { inner })
}

/// As [`fetch`], with the same grants, secrets, redirects and response limit,
/// but returns without waiting for the response (API 1.26), so the plugin keeps
/// serving commands, views and events while it is in flight; take the outcome
/// with [`PendingResponse::poll`]. A request the grants or secrets refuse fails
/// here, before anything connects. `timeout_ms` bounds the whole request (default
/// 30 s, at most 120 s) instead of the call's budget.
///
/// With `timer`, the IDE fires that [`schedule`] timer ([`crate::Event::Timer`], in the
/// window of the call that started the request) once the request finishes: poll
/// there instead of on a schedule. At most eight requests are pending per plugin,
/// counting finished ones not yet polled; keep the [`PendingResponse`] (in the
/// plugin's state) until then, as dropping it cancels the request.
///
/// ```no_run
/// # use openidea_plugin::{host, HttpRequest};
/// let pending = host::start_fetch(&HttpRequest::get("https://example.com/api/items"), Some("items-ready"))?;
/// // Later, in `handle_events` for `Event::Timer("items-ready")`:
/// if let Some(outcome) = pending.poll() {
///     let response = outcome?;
/// }
/// # Ok::<(), openidea_plugin::Error>(())
/// ```
pub fn start_fetch(request: &HttpRequest, timer: Option<&str>) -> Result<PendingResponse, Error> {
    imp::start_fetch(request, timer).map(|inner| PendingResponse { inner })
}

/// As [`start_fetch`], with [`HttpOptions`] (API 1.28).
pub fn start_fetch_with_options(
    request: &HttpRequest,
    timer: Option<&str>,
    options: &HttpOptions,
) -> Result<PendingResponse, Error> {
    imp::start_fetch_with_options(request, timer, options).map(|inner| PendingResponse { inner })
}

/// A request started with [`start_fetch`] (API 1.26). Dropping it cancels the
/// request if it is still in flight.
pub struct PendingResponse {
    inner: imp::PendingResponseRes,
}

impl PendingResponse {
    /// Unique among this plugin's pending requests.
    pub fn id(&self) -> u64 {
        imp::pending_response_id(&self.inner)
    }
    /// Never waits: `None` while the request is in flight, then its outcome as
    /// [`fetch`] would have returned it. The outcome is returned once; a later
    /// poll returns [`Error::Invalid`], and one after [`cancel`](Self::cancel)
    /// [`Error::Cancelled`].
    pub fn poll(&self) -> Option<Result<HttpResponse, Error>> {
        imp::pending_response_poll(&self.inner)
    }
    /// Stops the request and drops its outcome.
    pub fn cancel(&self) {
        imp::pending_response_cancel(&self.inner)
    }
}

/// A response whose body is still arriving (API 1.19). Dropping it closes the
/// connection.
pub struct ResponseStream {
    inner: imp::ResponseStreamRes,
}

/// The next piece of a [`ResponseStream`]'s body.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BodyChunk {
    pub bytes: Vec<u8>,
    /// The body has ended: later reads return no more bytes.
    pub done: bool,
}

impl ResponseStream {
    pub fn status(&self) -> u16 {
        imp::response_stream_status(&self.inner)
    }
    pub fn headers(&self) -> Vec<(String, String)> {
        imp::response_stream_headers(&self.inner)
    }
    /// The next bytes of the body, at most `max_bytes` (and 1 MiB). Waits up to
    /// `timeout_ms` within the call's budget; no bytes and `done == false`
    /// when nothing arrived in time. Zero only takes what already arrived.
    pub fn read(&self, max_bytes: u32, timeout_ms: u32) -> Result<BodyChunk, Error> {
        imp::response_stream_read(&self.inner, max_bytes, timeout_ms).map(|(bytes, done)| BodyChunk { bytes, done })
    }
    /// Reads the body as `text/event-stream`.
    pub fn events(self) -> crate::sse::EventStream {
        crate::sse::EventStream::new(self)
    }
    /// Closes the connection; reads then fail. Dropping the stream also closes it.
    pub fn close(&self) {
        imp::response_stream_close(&self.inner)
    }
}

/// A host-owned background WebSocket. Dropping it closes the connection.
pub struct WebSocket {
    inner: imp::WebSocketRes,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WebSocketRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub subprotocol: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WebSocketBatch {
    pub messages: Vec<Vec<u8>>,
    pub closed: bool,
}

impl WebSocket {
    pub fn connect(project: &Project, request: &WebSocketRequest) -> Result<Self, Error> {
        imp::websocket_connect(&project.inner, request).map(|inner| Self { inner })
    }
    pub fn id(&self) -> u64 {
        imp::websocket_id(&self.inner)
    }
    /// Sends a binary frame.
    pub fn send(&self, bytes: &[u8]) -> Result<(), Error> {
        imp::websocket_send(&self.inner, bytes)
    }
    /// Sends a text frame (API 1.26), for servers that only accept text.
    pub fn send_text(&self, text: &str) -> Result<(), Error> {
        imp::websocket_send_text(&self.inner, text)
    }
    pub fn drain(&self, limit: u32) -> Result<WebSocketBatch, Error> {
        imp::websocket_drain(&self.inner, limit)
    }
    pub fn close(&self) -> Result<(), Error> {
        imp::websocket_close(&self.inner)
    }
}

impl Drop for WebSocket {
    fn drop(&mut self) {
        // The WIT resource also closes on its own drop. Calling close here
        // keeps the native mock faithful to that lifecycle; host close is
        // intentionally idempotent.
        let _ = imp::websocket_close(&self.inner);
    }
}

/// Whether the user stored secret `name` (declared under `[[contributes.secrets]]`).
pub fn secret_is_set(name: &str) -> bool {
    imp::secret_is_set(name)
}

/// The content of view (or custom editor) `view` changed: the IDE renders it again.
pub fn refresh_view(view: &str) {
    imp::refresh_view(view)
}

/// Recomputes one of the plugin's native Project panes, optionally only below a given directory.
pub fn refresh_project_view(view_id: &str, directory: Option<&str>) -> Result<(), Error> {
    imp::refresh_project_view(view_id, directory)
}

/// Selects a native path in an owned pane or in the built-in `project` pane of the invoking window.
/// `None` for `focus` gives keyboard focus to the pane.
pub fn select_in_project_view(view_id: &str, path: &str, focus: Option<bool>) -> Result<(), Error> {
    imp::select_in_project_view(view_id, path, focus)
}

/// Sends `message` to the script of view `view`'s HTML body.
pub fn post_view_message(view: &str, message: &str) -> Result<(), Error> {
    imp::post_view_message(view, message)
}

/// Opens a terminal tab in the invoking window running the approved
/// `process:<program>` in the project root: logs that keep coming,
/// interactive sessions (`kubectl exec -it …`).
pub fn open_terminal(title: &str, program: &str, args: &[String]) -> Result<(), Error> {
    imp::open_terminal(title, program, args)
}

/// Triggers a Maven reload/sync in the invoking window (API 1.23).
/// Requires `build.run` and a trusted project.
pub fn reload_maven() -> Result<(), Error> {
    imp::reload_maven()
}

/// Runs, debugs, or saves a Maven goal configuration in the invoking window (API 1.23).
/// Requires `build.run` and a trusted project.
pub fn run_maven(request: &MavenRunRequest) -> Result<(), Error> {
    imp::run_maven(request)
}

/// Opens (or focuses) the read-only log tab `key` in the invoking window,
/// following `log`'s program (the approved `process:<program>`) in the project
/// root, with its toggles above the output. Only from a command or event of a
/// window; `title` at most 256 characters, `key` 128, at most 32 toggles.
pub fn open_log_tab(key: &str, title: &str, log: &crate::details::ProcessLog) -> Result<(), Error> {
    imp::open_log_tab(key, title, log)
}

pub fn open_location(path: &str, line: u32, column: u32) -> Result<(), Error> {
    imp::open_location(path, line, column)
}

/// One of the plugin's settings (`[contributes.settings]`) as JSON: the
/// user's value (project over global) or the schema's default.
pub fn setting(key: &str) -> Option<String> {
    imp::setting(key)
}

/// Opens Settings at one of the plugin's own pages in the window the current
/// command or event came from (API 1.19): `page` is the `id` of a
/// `[[contributes.settings.pages]]` entry, `None` for the plugin's settings
/// node itself, or `#<key>` / `<page>#<key>` to scroll to and focus a specific
/// setting field. Lets a notice say "change it in Settings" with a button that
/// goes there. `Invalid` outside a command or event; `NotFound` for an
/// undeclared page or setting key.
pub fn open_settings(page: Option<&str>) -> Result<(), Error> {
    imp::open_settings(page)
}

/// Opens Settings › Plugins at this plugin's permissions (API 1.19), where the
/// user can grant an optional capability that was refused. `Invalid` outside
/// a command or event.
pub fn open_permissions() -> Result<(), Error> {
    imp::open_permissions()
}

/// A boolean setting.
pub fn setting_bool(key: &str) -> Option<bool> {
    setting(key).and_then(|v| v.parse().ok())
}

/// A string setting.
pub fn setting_string(key: &str) -> Option<String> {
    let v = setting(key)?;
    let inner = v.strip_prefix('"')?.strip_suffix('"')?;
    Some(crate::text::unescape_json(inner))
}

/// A number setting.
pub fn setting_number(key: &str) -> Option<f64> {
    setting(key).and_then(|v| v.parse().ok())
}

/// Runs the approved `process:<program>` in the plugin's data directory
/// (see [`Project::run_process`] to run it in a project).
pub fn run_process(program: &str, args: &[String], stdin: Option<&str>) -> Result<ProcessOutput, Error> {
    imp::run_process(program, args, None, stdin)
}

/// A program with its arguments and the environment added to the inherited one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Command {
    pub program: String,
    pub args: Vec<String>,
    /// Variables added to the inherited environment: at most 64, names at most
    /// 256 bytes, values at most 4 KiB, no NUL or '=' in names, no NUL in values.
    /// Existing names in the prepared child environment (including login-shell
    /// PATH) fail with an error naming the key. Windows names compare without
    /// case. Variables are never replaced or removed.
    pub env: Vec<(String, String)>,
}

impl Command {
    /// Selects the program approved by a `process:<program>` grant.
    pub fn new(program: &str) -> Self {
        Self { program: program.to_owned(), args: Vec::new(), env: Vec::new() }
    }

    /// Appends one argument.
    pub fn arg(mut self, arg: &str) -> Self {
        self.args.push(arg.to_owned());
        self
    }

    /// Appends arguments in order.
    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        self.args.extend(args.into_iter().map(|a| a.as_ref().to_owned()));
        self
    }

    /// Adds a variable; an inherited or duplicate name is an error at spawn.
    pub fn env(mut self, name: &str, value: &str) -> Self {
        self.env.push((name.to_owned(), value.to_owned()));
        self
    }
}

/// What a kept-running program printed since the last read, and its exit status
/// once it ended.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Chunk {
    pub stdout: String,
    pub stderr: String,
    pub status: Option<i32>,
}

/// A program kept running behind a handle ([`start`]). Dropping it ends the
/// program, as the host does when the plugin instance goes away.
pub struct Child {
    inner: imp::ChildRes,
}

impl Child {
    /// What it printed since the last read, up to 1 MiB per stream, or one
    /// whole character when `max_bytes` is smaller. `status` is `Some` in the
    /// chunk that holds the last of its output: poll until it is set.
    pub fn poll(&self, max_bytes: u32) -> Result<Chunk, Error> {
        imp::child_poll(&self.inner, max_bytes)
    }

    /// Writes `text` to its stdin.
    pub fn write(&self, text: &str) -> Result<(), Error> {
        imp::child_write(&self.inner, text)
    }

    /// Closes its stdin, so a program reading it sees the end.
    pub fn close_stdin(&self) -> Result<(), Error> {
        imp::child_close_stdin(&self.inner)
    }

    /// Ends it; `status` becomes known right away (-1 when a signal ended it).
    pub fn kill(&self) -> Result<(), Error> {
        imp::child_kill(&self.inner)
    }

    /// Waits up to `timeout_ms` for it to end (0 only checks), then reads it.
    /// When more is left than one chunk holds, `status` comes with a later [`poll`](Self::poll).
    pub fn wait(&self, timeout_ms: u32) -> Result<Chunk, Error> {
        imp::child_wait(&self.inner, timeout_ms)
    }
}

/// Checks a process grant without prompting or launching it (API 1.26).
/// As for [`run_command`], project choices override the global executable.
pub fn program_state(program: &str, project: Option<&Project>) -> Result<ProgramState, Error> {
    imp::program_state(program, project.map(|p| &p.inner))
}

/// From a window command or user action, ask to approve the program now
/// on PATH for a [`ProgramState::NotApproved`] grant (API 1.26). Returns
/// [`Error::NotFound`] if still missing and [`Error::Cancelled`] on refusal.
pub fn approve_program(program: &str) -> Result<ProgramState, Error> {
    imp::approve_program(program)
}

/// Runs a [`Command`] to its end (API 1.3). Its environment only adds new
/// variables; an existing key fails with an error naming it.
pub fn run_command(cmd: &Command, project: Option<&Project>, stdin: Option<&str>) -> Result<ProcessOutput, Error> {
    imp::run_command(cmd, project.map(|p| &p.inner), stdin)
}

/// Options for process execution and streaming (API 1.15).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProcessOptions {
    /// Maximum bytes captured per stream before returning an error (up to 128 MiB; default 16 MiB).
    pub max_output_bytes: Option<u32>,
    /// In-flight buffer size per stream for streaming backpressure (default 256 KiB, max 4 MiB).
    pub buffer_bytes: Option<u32>,
}

/// Runs a [`Command`] with configurable capture options (API 1.15).
pub fn run_captured(
    cmd: &Command,
    project: Option<&Project>,
    stdin: Option<&str>,
    options: Option<ProcessOptions>,
) -> Result<ProcessOutput, Error> {
    imp::run_captured(cmd, project.map(|p| &p.inner), stdin, options)
}

/// Starts a [`Command`] with backpressure-driven lossless streaming (API 1.15).
pub fn start_stream(cmd: &Command, project: Option<&Project>, options: Option<ProcessOptions>) -> Result<Child, Error> {
    imp::start_stream(cmd, project.map(|p| &p.inner), options).map(|inner| Child { inner })
}

/// Starts a [`Command`] and keeps it running behind a [`Child`] (at most 8 per
/// plugin instance, API 1.3). Closing the invoking window ends its processes.
pub fn start(cmd: &Command, project: Option<&Project>) -> Result<Child, Error> {
    imp::start(cmd, project.map(|p| &p.inner)).map(|inner| Child { inner })
}

/// Projects open in any window. Needs `project.read`.
pub fn projects() -> Result<Vec<Project>, Error> {
    Ok(imp::projects()?.into_iter().map(|inner| Project { inner }).collect())
}

/// The deepest open project containing an absolute document path, including in providers.
/// Obtaining the handle needs no capability; reading it still needs `project.read`.
pub fn project_of(path: &str) -> Option<Project> {
    imp::project_of(path).map(|inner| Project { inner })
}

/// The project of the window this call serves (API 1.18): the invoking window's in commands
/// and events, the editor's window's in `gutter_actions` and `hover_actions`; `None` when the
/// call serves no window. Unlike [`project_of`], it tells overlapping projects apart.
/// Obtaining the handle needs no capability; reading it still needs `project.read`.
pub fn invoking_project() -> Option<Project> {
    imp::invoking_project().map(|inner| Project { inner })
}

/// A file open in an editor.
pub struct TextEditor {
    inner: imp::EditorRes,
}

impl TextEditor {
    /// Changes this window's selections. Commands/events only; no capability needed.
    pub fn set_selections(&self, ranges: &[Range]) -> Result<(), Error> {
        imp::editor_set_selections(&self.inner, ranges)
    }
    /// Scrolls a range into view in this window. Commands/events only; no capability needed.
    pub fn reveal(&self, range: Range) -> Result<(), Error> {
        imp::editor_reveal(&self.inner, range)
    }

    pub fn path(&self) -> String {
        imp::editor_path(&self.inner)
    }

    pub fn language(&self) -> String {
        imp::editor_language(&self.inner)
    }

    /// Current version and text. Needs `editor.read`.
    pub fn document(&self) -> Result<Document, Error> {
        imp::editor_document(&self.inner)
    }

    /// Selections when the command was invoked. Needs `editor.read`.
    pub fn selections(&self) -> Result<Vec<Range>, Error> {
        imp::editor_selections(&self.inner)
    }

    /// First and last document line (0-based, inclusive) on screen when the command or event
    /// was invoked; `None` when the editor is not shown. Needs `editor.read` (API 1.21).
    pub fn visible_lines(&self) -> Result<Option<(u32, u32)>, Error> {
        imp::editor_visible_lines(&self.inner)
    }

    /// Applies `edits` (in `version`'s coordinates, not overlapping) as one
    /// undoable change; [`Error::Stale`] if the document changed meanwhile.
    /// Returns the new version. Needs `editor.write`.
    pub fn apply_edits(&self, version: u64, edits: &[TextEdit]) -> Result<u64, Error> {
        imp::editor_apply(&self.inner, version, edits)
    }

    /// Replaces every selection with `f(selected text)` in one undoable
    /// change, retrying once if the user typed in between. Cursors get
    /// `f("")` inserted. Needs `editor.read` and `editor.write`.
    pub fn transform_selections(&self, mut f: impl FnMut(&str) -> String) -> Result<u64, Error> {
        let selections = self.selections()?;
        let mut last = Error::Stale;
        for _ in 0..2 {
            let doc = self.document()?;
            let mut edits = Vec::with_capacity(selections.len());
            for r in &selections {
                let old = doc.text_in(*r).ok_or_else(|| Error::Invalid("selection outside the document".into()))?;
                let new = f(old);
                if new != old {
                    edits.push(TextEdit { range: *r, text: new });
                }
            }
            match self.apply_edits(doc.version, &edits) {
                Err(Error::Stale) => last = Error::Stale,
                other => return other,
            }
        }
        Err(last)
    }
}

/// Reads the time left in this call without extending it (API 1.26).
/// Leave a margin for returning the answer after a blocking operation.
pub fn call_budget() -> CallBudget {
    imp::call_budget()
}

/// A progress indicator in the status bar. Drop the handle to finish.
pub struct Task {
    inner: imp::TaskRes,
}

impl Task {
    /// `done` of `total` units (`None`: indeterminate), with a short status.
    pub fn report(&self, done: u32, total: Option<u32>, message: Option<&str>) {
        imp::task_report(&self.inner, done, total, message)
    }

    /// The user cancelled it: stop soon and return.
    pub fn is_cancelled(&self) -> bool {
        imp::task_cancelled(&self.inner)
    }
}

/// Starts a task for this call, extending its budget to 60 s instead of 5 s.
pub fn begin_task(title: &str, cancellable: bool) -> Task {
    Task { inner: imp::begin_task(title, cancellable) }
}

/// Starts a window-bound task that survives across calls without extending
/// their budgets (API 1.26). Keep the handle until the job finishes. Cancel
/// delivers [`crate::Event::Other`] with kind `task-cancelled` and the id as
/// a JSON string, and releases the idle pin. Up to four may be open, each
/// with a unique 1–128 byte id.
pub fn begin_detached_task(id: &str, title: &str) -> Result<Task, Error> {
    imp::begin_detached_task(id, title).map(|inner| Task { inner })
}

/// Writes to the IDE log, tagged with the plugin id.
pub fn log(level: LogLevel, message: &str) {
    imp::log(level, message)
}

/// Shows a notification balloon in the window the command or events came
/// from (every window when there is none).
pub fn notify(level: NotificationLevel, title: &str, body: &str) {
    imp::notify(level, title, body)
}

/// Shows or updates the plugin's status bar item `id` (at most 8).
pub fn set_status_item(id: &str, item: &StatusItem) {
    imp::set_status_item(id, item)
}

pub fn remove_status_item(id: &str) {
    imp::remove_status_item(id)
}

/// Replaces the plugin's console highlight rules (API 1.12); an empty list removes them.
/// Every window applies them to the stdout and stderr lines of its Run and Debug consoles;
/// the plugin never sees the output. The first enabled whole-line rule that matches styles
/// the line instead of its log level colour; match-only rules style their matches on top, an
/// earlier rule winning where they overlap. At most 100 rules; an invalid one fails the call
/// and keeps the previous rules. They go away when the plugin stops. Needs no capability.
pub fn set_console_rules(rules: &[ConsoleRule]) -> Result<(), Error> {
    imp::set_console_rules(rules)
}

/// Replaces the plugin's clickable console link rules for Run and Debug consoles (API 1.21).
pub fn set_console_links(rules: &[ConsoleLinkRule]) -> Result<(), Error> {
    imp::set_console_links(rules)
}

/// Sets the plugin's context key that `when` clauses test as `plugin.<id>.<key>`, in
/// the window the current command or event came from (every window when there is
/// none): `set_context("connected", true)`. A window's value takes precedence over
/// the global one. The key is 1-64 of `A-Za-z0-9_-`; at most 100 keys.
pub fn set_context(key: &str, value: impl Into<ContextValue>) -> Result<(), Error> {
    imp::set_context(key, value.into())
}

/// Removes the key [`set_context`] set in the same scope.
pub fn remove_context(key: &str) {
    imp::remove_context(key)
}

/// Copies `text` to the system clipboard. Needs `clipboard`.
pub fn copy_to_clipboard(text: &str) -> Result<(), Error> {
    imp::copy_to_clipboard(text)
}

/// API 1.11: the clipboard's text and image (PNG bytes) on the user's machine; both `None`
/// when it holds neither. Needs `clipboard.read`, and works only in a command the user ran
/// or a view action from a window: event handlers, background work, web view messages
/// and commands run through [`execute_command`] get `Error::Denied`. Text or an image over
/// 16 MiB is `Error::Failed`. In a remote project the user confirms first (refused: `Denied`).
pub fn read_clipboard() -> Result<ClipboardContent, Error> {
    imp::read_clipboard()
}

/// Opens an `http://` or `https://` URL in the user's default browser.
pub fn open_url(url: &str) -> Result<(), Error> {
    imp::open_url(url)
}

/// Shows a list and waits for the chosen key, or `None` when dismissed.
/// Works in a command/event of a window, or while resolving a selected code
/// or file action in its editor's window; [`Error::Invalid`] otherwise.
/// Needs no capability. Waiting doesn't count against the call's budget,
/// but the plugin handles nothing else meanwhile.
pub fn pick(title: &str, items: &[PickItem]) -> Result<Option<String>, Error> {
    imp::pick(title, items)
}

/// `pick` shown as the native list popup at 0-based `line` of `path` when that
/// file's editor is visible in the call's window (API 1.22); elsewhere it falls
/// back to the centred `pick`. Returns the chosen key, or `none` when dismissed.
/// Same rules as `pick`: no capability needed, waiting is outside the call's
/// budget, and it fails with `invalid` outside a window.
pub fn pick_at(title: &str, path: &str, line: u32, items: &[PickItem]) -> Result<Option<String>, Error> {
    imp::pick_at(title, path, line, items)
}

/// Like [`pick`], with any number of items chosen.
pub fn pick_many(title: &str, items: &[PickItem]) -> Result<Option<Vec<String>>, Error> {
    imp::pick_many(title, items)
}

/// Opens a searchable picker in a window command or event. The host filters
/// loaded items immediately, then asks for a page after typing pauses. Reuse
/// the same key for each item across queries. Errors are displayed for retry.
/// The callback runs in this invocation with its existing grants and budget.
/// Returns all chosen keys (one for single selection), or None on dismissal.
pub fn pick_search(
    title: &str,
    initial: &[PickItem],
    multiple: bool,
    search: impl FnMut(&str, Option<&str>) -> Result<PickPage, Error>,
) -> Result<Option<Vec<String>>, Error> {
    imp::pick_search(title, initial, multiple, search)
}

/// Asks for a line of text, pre-filled with `value`; `None` when dismissed.
/// Same rules as [`pick`].
pub fn input(prompt: &str, value: Option<&str>) -> Result<Option<String>, Error> {
    imp::input(prompt, value)
}

/// Asks for text over several lines, pre-filled with `value`; `None` when
/// dismissed. Only from a command or event of a window; the dialog confirms
/// on Cmd/Ctrl+Enter.
pub fn input_multiline(prompt: &str, value: Option<&str>) -> Result<Option<String>, Error> {
    imp::input_multiline(prompt, value)
}

/// Reads the next key pressed in the calling window's focused editor (API 1.28)
/// as its DOM `KeyboardEvent.key` string (`"a"`, `"Escape"`, `"ArrowUp"`, …),
/// or `None` when the editor loses focus, the prompt closes or the call is
/// cancelled. Auto-repeat, IME composition and a bare modifier key are ignored;
/// the editor does not handle the returned key. Requires `events.input`. Same
/// window rules as [`pick`], and waiting doesn't count against the call's budget.
pub fn read_key() -> Result<Option<String>, Error> {
    imp::read_key()
}

/// Asks for confirmation: `true` on OK, `false` on Cancel or Escape.
/// Same rules as [`pick`].
pub fn confirm(title: &str, body: &str) -> Result<bool, Error> {
    imp::confirm(title, body)
}

/// Shows an info, warning or error dialog with an OK button (API 1.23).
/// OK or Escape completes successfully; cancelling the request or closing its
/// window returns an error. Same window and budget rules as [`pick`]. Needs no capability.
pub fn message(kind: NotificationLevel, title: &str, body: &str) -> Result<(), Error> {
    imp::message(kind, title, body)
}

/// Brings one of the plugin's declared views to the front in the window the
/// current command or event came from.
pub fn reveal_view(view: &str) -> Result<(), Error> {
    imp::reveal_view(view)
}

/// Opens a declared `popup = true` dialog anchored to `range` in `path` when
/// that file's editor is visible in the invoking window, or moves it there if
/// already open (API 1.28). Falls back to the default centred popup when no
/// visible editor shows `path` or `range` is out of bounds.
pub fn reveal_view_at(view: &str, path: &str, range: Range) -> Result<(), Error> {
    imp::reveal_view_at(view, path, range)
}

/// Sets (`Some`) or clears (`None`) the stripe badge of this plugin's view
/// `view` in the invoking window (API 1.21). Badge text is at most 4
/// characters (longer values fail with [`Error::Invalid`]); numeric strings
/// above 99 display as `"99+"`, and `None`, `""` or `"0"` clears the badge.
pub fn set_view_badge(view: &str, badge: Option<&str>) -> Result<(), Error> {
    imp::set_view_badge(view, badge)
}

/// The IDE's UI language as a BCP 47 tag (`en`, `fr`, `zh-CN`, …), for the
/// text the plugin builds itself (notifications, error messages, HTML). The
/// strings of the manifest and of views are translated by the IDE from the
/// package's `locales/<tag>.json`. Read it when the text is made: it follows
/// a change of language.
pub fn locale() -> String {
    imp::locale()
}

/// Whether the IDE window is light or dark (API 1.26): the appearance of the
/// active theme, the same one HTML views get as `data-theme`. It follows a
/// theme change and the OS light/dark setting; High Contrast is
/// [`Appearance::Dark`]. Read it when the colours are chosen.
pub fn appearance() -> Appearance {
    imp::appearance()
}

/// Returns the active HTTP Client environment selected in the calling window
/// for `path`, or the one selected there last when `path` is `None`.
pub fn http_environment(path: Option<&str>) -> Option<String> {
    imp::http_environment(path)
}

/// Sets the active HTTP Client environment in the calling window for `path`
/// (or the active `.http` editor when `path` is `None`), immediately updating
/// OpenIDEA's native `.http` toolbar dropdown.
pub fn set_http_environment(path: Option<&str>, environment: Option<&str>) -> Result<(), Error> {
    imp::set_http_environment(path, environment)
}

/// Subscribe to project-relative path globs for file-opened, file-saved or files-changed.
/// Replaces the previous filter. Empty globs pause delivery; `subscribe` restores all paths.
/// Requires `events`. Register during activation before the events you want to observe.
pub fn subscribe_paths(kind: &str, globs: &[&str]) -> Result<(), Error> {
    imp::subscribe_paths(kind, globs)
}

/// Subscribe to project-relative path globs with options (including debounce_ms).
/// Requires `events`. Register during activation before the events you want to observe (API 1.18).
pub fn subscribe_paths_with_options(kind: &str, options: &crate::SubscriptionOptions) -> Result<(), Error> {
    imp::subscribe_paths_with_options(kind, options)
}

/// Samples the invoking window's current native input source under `events.input` (API 1.26).
/// Does not subscribe or switch anything. Returns `None` for startup without a window,
/// a window without focus, and hosts that do not support the read, including a
/// remote project's server.
pub fn current_input_method() -> Result<Option<InputMethodSnapshot>, Error> {
    imp::current_input_method()
}

/// Delivers `kind` events to [`crate::Plugin::handle_events`] for the rest of
/// the session (also after the instance is reclaimed: an event activates the
/// plugin again). Needs `events` (`events.input` for `ActionPerformed`).
pub fn subscribe(kind: EventKind) -> Result<(), Error> {
    imp::subscribe(kind)
}

pub fn unsubscribe(kind: EventKind) {
    imp::unsubscribe(kind)
}

/// Watches files and directories outside the project of the window this call
/// serves (a command or an event), replacing what the plugin watched for that
/// project; an empty list stops (API 1.18). Changes arrive as
/// [`crate::Event::WatchedFilesChanged`].
///
/// Each path is absolute (or `~/…`), exists, and is covered by an `fs.read:<path>`
/// grant where it really is (a link out of the grant is `Denied`). Paths inside the
/// project are `Invalid`: [`crate::Event::FilesChanged`] reports them. At most 32.
/// A file is watched across atomic saves, removal and re-creation; a directory for
/// its own entries, not recursively, and once removed it is no longer watched.
/// Batches are debounced and coalesced, so read the files again rather than
/// replaying steps; a rename is the old path removed and the new one created.
/// Watches end when the project or its window closes or the plugin stops (also when
/// a grant is revoked); idle reclaim keeps them. Nothing remote is watched: files
/// behind a URL need the plugin's own refresh. Needs `events`.
pub fn watch_paths(paths: &[&str]) -> Result<(), Error> {
    imp::watch_paths(paths)
}

/// Wakes this plugin once, `after_ms` milliseconds from now (API 1.21): an
/// [`crate::Event::Timer`] with `id` arrives carrying the window (if any) of the call that
/// set it.
///
/// When scheduled from a windowless call (`Plugin::activate`, `Event::Scheduled`, or another
/// windowless timer), the timer is global: delivery runs with `client` and `workspace_root`
/// set to `None` (`invocation.project()` returns `None`), even while a project window is open.
/// Check `invocation.project()` or schedule from a window command or project event when
/// per-project work is needed.
///
/// Setting an `id` again replaces it, so backoff is the plugin's own: set the next delay
/// when the timer fires. An idle plugin is activated for it.
///
/// `after_ms` is 250 to 86,400,000 (a day); `id` is 1-128 bytes without control
/// characters; at most 16 timers are pending per plugin (`Invalid` past that). Timers
/// end when they fire, on [`cancel_schedule`], when the window they were scheduled from
/// closes, or when the plugin stops; idle reclaim keeps them. Needs no capability.
pub fn schedule(id: &str, after_ms: u32) -> Result<(), Error> {
    imp::schedule(id, after_ms)
}

/// Cancels the pending [`schedule`] timer `id` (API 1.21); an unknown id does nothing.
pub fn cancel_schedule(id: &str) {
    imp::cancel_schedule(id)
}

/// Files outside the open projects, for a program the plugin integrates with
/// or a tool installed elsewhere. Outside [`fs::plugin_dir`] and the plugin's
/// install directory (read-only), paths need an `fs.read:<path>` (reading) or
/// `fs.write:<path>` (writing) grant covering it; without one a call returns
/// [`Error::Denied`] naming the capability the manifest has to declare. Paths
/// are absolute, or start with `~/` for the user's home. A file inside a
/// project is [`Project::read_file`] / [`Project::write_file`].
pub mod fs {
    use super::imp;
    use crate::types::{Error, FileKind, FileStat};

    /// The plugin's private persistent directory (0700, owner-only ACL on
    /// Windows), removed on uninstall. Files created here are owner-only and
    /// need no `fs.*` grants. Suitable for editor content and large caches;
    /// retained across idle reclaim, reload, and application restarts.
    pub fn plugin_dir() -> Result<String, Error> {
        imp::fs_plugin_dir()
    }

    /// An entry of a directory ([`read_dir`]).
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct DirEntry {
        /// The entry's name, without its directory.
        pub name: String,
        pub kind: FileKind,
    }

    /// A text file, decoded as the editor decodes it (BOM and encoding
    /// detection), at most 16 MiB; unsaved editor contents win.
    pub fn read_file(path: &str) -> Result<String, Error> {
        imp::fs_read_file(path)
    }

    /// The bytes of a file (images, class files, archives), at most 16 MiB.
    pub fn read_bytes(path: &str) -> Result<Vec<u8>, Error> {
        imp::fs_read_bytes(path)
    }

    /// A slice of a file on disk, returned by [`read_range`].
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct ByteRange {
        /// Byte offset of the returned data, clamped to the file size.
        pub offset: u64,
        pub data: Vec<u8>,
        /// Size of the opened file before reading.
        pub size: u64,
    }

    /// Reads up to `max` bytes from `offset` using the same grants as
    /// [`read_bytes`]. Each call returns at most 16 MiB. The file may be larger.
    /// At or beyond EOF, returns no bytes and clamps the offset to the size.
    pub fn read_range(path: &str, offset: u64, max: u32) -> Result<ByteRange, Error> {
        imp::fs_read_range(path, offset, max)
    }

    /// A file's size in bytes and opaque revision on disk (API 1.28).
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct SourceVersion {
        pub size: u64,
        pub revision: String,
    }

    /// Capture before scanning with [`read_range`] and recheck before showing a preview.
    /// The revision detects replacement, truncation and appends, but not an in-place
    /// edit that preserves both the size and the modification time.
    pub fn source_version_of(path: &str) -> Result<SourceVersion, Error> {
        imp::fs_source_version_of(path)
    }

    /// Starts an atomic rewrite (API 1.28). Pass the same path twice for an in-place
    /// save. Needs read access to `source` and write access to `target`. Returns
    /// [`Error::Stale`] if `source` no longer matches the revision from [`source_version_of`].
    pub fn begin_write(source: &str, expected_revision: &str, target: &str) -> Result<WriteSession, Error> {
        imp::fs_begin_write(source, expected_revision, target).map(|inner| WriteSession { inner })
    }

    /// Builds the target in call order. A failed operation invalidates the session;
    /// dropping it without [`commit`] discards all output.
    pub struct WriteSession {
        inner: imp::WriteSessionRes,
    }

    impl WriteSession {
        /// Appends exactly `length` bytes from absolute byte `offset` in the original
        /// source, without transferring them to the plugin. The range must fit in the file.
        pub fn copy_range(&self, offset: u64, length: u64) -> Result<(), Error> {
            imp::fs_copy_range(&self.inner, offset, length)
        }

        /// Appends new bytes, at most 16 MiB per call.
        pub fn append(&self, data: &[u8]) -> Result<(), Error> {
            imp::fs_append(&self.inner, data)
        }
    }

    /// Publishes exactly the assembled bytes, with no implicit suffix. Returns
    /// [`Error::Stale`] if the source or target changed, or [`Error::Invalid`]
    /// if the target has unsaved editor changes.
    pub fn commit(session: WriteSession) -> Result<(), Error> {
        imp::fs_commit(session.inner)
    }

    /// Metadata of an existing path; a missing path is [`Error::NotFound`].
    pub fn stat(path: &str) -> Result<FileStat, Error> {
        imp::fs_stat(path)
    }

    /// The entries directly under a directory, sorted by name, at most 4096;
    /// a file is [`Error::Invalid`].
    pub fn read_dir(path: &str) -> Result<Vec<DirEntry>, Error> {
        imp::fs_read_dir(path)
    }

    /// Replaces the text of a file, or creates it, at most 16 MiB: in one step,
    /// keeping the file's encoding and BOM (a new file is UTF-8). Needs an
    /// `fs.write:<path>` grant, which doesn't imply reading.
    ///
    /// [`Error::Invalid`] when the text can't be written in the file's
    /// encoding, the directory is missing, the path is a directory, or an
    /// editor holds unsaved changes for the file (save them first).
    pub fn write_file(path: &str, text: &str) -> Result<(), Error> {
        imp::fs_write_file(path, text)
    }

    /// Replaces the bytes of a file, or creates it, at most 16 MiB, in one
    /// step; fails like [`write_file`].
    pub fn write_bytes(path: &str, bytes: &[u8]) -> Result<(), Error> {
        imp::fs_write_bytes(path, bytes)
    }
}

/// The plugin's persistent key-value store (≤ 64 MiB of UTF-8 keys and values).
/// Needs `storage`; rejected writes preserve the stored data.
pub mod storage {
    use super::imp;
    use crate::types::Error;

    pub fn get(key: &str) -> Result<Option<String>, Error> {
        imp::storage_get(key)
    }

    pub fn set(key: &str, value: &str) -> Result<(), Error> {
        imp::storage_set(key, value)
    }

    pub fn delete(key: &str) -> Result<(), Error> {
        imp::storage_delete(key)
    }

    /// Keys starting with `prefix`, sorted.
    pub fn keys(prefix: &str) -> Result<Vec<String>, Error> {
        imp::storage_keys(prefix)
    }
}

#[cfg(target_arch = "wasm32")]
#[doc(hidden)]
pub use imp::{event as __event, range_from as __range_from, range_to as __range_to};

/// Chooses a directory on the UI machine. `None` when dismissed; no capability.
/// Only from a command or event of a window; waiting is excluded from the budget.
pub fn pick_directory(title: &str, initial: Option<&str>) -> Result<Option<String>, Error> {
    imp::pick_directory(title, initial)
}

/// Choose a file in the invoking window. Returns its absolute host path or `None` on cancellation.
/// The choice grants no filesystem access and requires an interactive call.
pub fn pick_file(title: &str, dialog: &FileDialog) -> Result<Option<String>, Error> {
    imp::pick_file(title, dialog)
}

/// Requests the normal File > Open flow, including project trust, in the
/// invoking window (`false`) or a new window (`true`). No capability.
/// Only commands/events of a window can request this; errors opening the
/// project are shown by that window. `path` belongs to the UI machine.
pub fn open_project(path: &str, new_window: bool) -> Result<(), Error> {
    imp::open_project(path, new_window)
}

/// [`notify`] with up to three buttons; each runs one of this plugin's
/// declared commands in the balloon's window and dismisses the balloon. An
/// invalid action or an undeclared command is an error and nothing is shown.
pub fn notify_with_actions(
    level: NotificationLevel,
    title: &str,
    body: &str,
    actions: &[NotificationAction],
) -> Result<(), Error> {
    imp::notify_with_actions(level, title, body, actions)
}

#[cfg(target_arch = "wasm32")]
#[doc(hidden)]
pub fn __diagnostic_to(d: &Diagnostic) -> crate::bindings::openidea::plugin::diagnostics::Diagnostic {
    imp::diagnostic_to(d)
}

/// Overrides an item in the invoking window, until removed or the window/plugin closes.
pub fn set_window_status_item(id: &str, item: &StatusItem) -> Result<(), Error> {
    imp::set_window_status_item(id, item)
}
/// Removes this window's status override, exposing the global item.
pub fn remove_window_status_item(id: &str) -> Result<(), Error> {
    imp::remove_window_status_item(id)
}

/// [`set_status_item`] with a menu (API 1.14): clicking the item opens `menu`
/// anchored to it instead of running the item's command; choosing an action runs
/// its command. At most 64 entries; an empty menu is the same as [`set_status_item`].
/// Fails without changing anything when an action names a command the plugin
/// doesn't declare.
pub fn set_status_item_menu(id: &str, item: &StatusItem, menu: &[StatusMenuEntry]) -> Result<(), Error> {
    imp::set_status_item_menu(id, item, menu)
}

/// [`set_window_status_item`] with a menu, as [`set_status_item_menu`] (API 1.14).
pub fn set_window_status_item_menu(id: &str, item: &StatusItem, menu: &[StatusMenuEntry]) -> Result<(), Error> {
    imp::set_window_status_item_menu(id, item, menu)
}

/// An approved byte stream on the project machine (the server in remote projects).
pub struct Connection {
    inner: imp::ConnectionRes,
}
impl Connection {
    /// Writes at most 1 MiB.
    pub fn write(&self, bytes: &[u8]) -> Result<(), Error> {
        imp::ipc_write(&self.inner, bytes)
    }
    /// Reads up to 1 MiB; empty on timeout or EOF.
    pub fn read(&self, max_bytes: u32, timeout_ms: u32) -> Result<Vec<u8>, Error> {
        imp::ipc_read(&self.inner, max_bytes, timeout_ms)
    }
    /// Closes this stream. Dropping it also closes it.
    pub fn close(&self) -> Result<(), Error> {
        imp::ipc_close(&self.inner)
    }
}
/// Connects to a granted absolute socket path or Windows named pipe (API 1.4).
pub fn ipc_connect(name: &str) -> Result<Connection, Error> {
    imp::ipc_connect(name).map(|inner| Connection { inner })
}

/// Executes a stable action or plugin command in the invoking window (API 1.4).
/// Requires high-risk `ide.commands`, except for this plugin's declared commands.
/// IDE actions return `None`; plugin commands return their result. Waiting instances
/// cannot re-enter themselves; command nesting is bounded. A confirmed `destructive` MCP
/// tool call may run only this plugin's own `pluginExecutor.<plugin-id>.run` and `.debug`
/// (OpenIDEA with API 1.26).
pub fn execute_command(id: &str, arg: Option<&str>) -> Result<Option<String>, Error> {
    imp::execute_command(id, arg)
}

/// Stores a declared secret in the desktop keychain; requires `secrets`.
pub fn secret_set(name: &str, value: &str) -> Result<(), Error> {
    imp::secret_set(name, value)
}
/// Deletes a declared secret; requires `secrets`.
pub fn secret_delete(name: &str) -> Result<(), Error> {
    imp::secret_delete(name)
}
/// A one-shot browser redirect on the desktop, including for remote projects.
pub struct Loopback {
    inner: imp::LoopbackRes,
}
impl Loopback {
    /// The authorization flow's loopback redirect URI.
    pub fn redirect_uri(&self) -> String {
        imp::loopback_uri(&self.inner)
    }
    /// Awaits the raw query string; `None` on timeout. Waiting excludes the call budget.
    pub fn wait(&self, timeout_ms: u32) -> Result<Option<String>, Error> {
        imp::loopback_wait(&self.inner, timeout_ms)
    }
}
/// Begins an OAuth redirect listener in the invoking window (no capability).
pub fn begin_loopback(path: &str) -> Result<Loopback, Error> {
    imp::begin_loopback(path).map(|inner| Loopback { inner })
}
/// Begins an OAuth redirect listener on an explicit unprivileged loopback port (`1024..=65535`,
/// returning `http://localhost:<port>/<path>`), or an ephemeral port when `port == 0` (API 1.23).
pub fn begin_loopback_port(path: &str, port: u16) -> Result<Loopback, Error> {
    imp::begin_loopback_port(path, port).map(|inner| Loopback { inner })
}

/// Appends to a plugin-owned Output tab's 1 MiB ring buffer.
pub fn output_append(channel: &str, text: &str) -> Result<(), Error> {
    imp::output_append(channel, text)
}
/// Clears a plugin-owned output channel.
pub fn output_clear(channel: &str) -> Result<(), Error> {
    imp::output_clear(channel)
}
/// Reveals a read-only Output tab in the invoking window.
pub fn output_reveal(channel: &str) -> Result<(), Error> {
    imp::output_reveal(channel)
}

/// The invoking window's open editors. Requires editor.read; commands/events only.
pub fn open_editors() -> Result<Vec<OpenEditor>, Error> {
    imp::open_editors()
}
/// The language id the IDE assigns to `path` by file name and extension only
/// (API 1.28), or `None` for unknown paths and plain text. Uses the invoking
/// project's language registry, or the global one outside a project, including
/// the user's file type associations and languages from enabled plugins. Does not
/// read the file, touch the filesystem or require project trust; available from
/// providers, commands, activation and background/timer calls.
pub fn language_for_path(path: &str) -> Option<String> {
    imp::language_for_path(path)
}
/// Opens a project file (project.read), a plugin-dir file, or a file in the
/// plugin's install directory, optionally selecting a range.
/// Only available in commands/events of a window.
pub fn open_editor(path: &str, selection: Option<Range>) -> Result<(), Error> {
    imp::editor_open(path, selection)
}
/// [`open_editor`] in the built-in text editor even when a custom editor claims
/// the file, as the IDE's own "Open as Text" does (API 1.19).
pub fn open_editor_as_text(path: &str, selection: Option<Range>) -> Result<(), Error> {
    imp::editor_open_as_text(path, selection)
}
/// The invoking window's project Problems view. Requires project.read. Empty for remote projects.
pub fn problems(path: Option<&str>) -> Result<Vec<FileProblems>, Error> {
    imp::problems(path)
}
/// Replace a file's editor decorations. Requires project.read; 10,000 items/file, 50 sets.
pub fn set_decorations(path: &str, set: &str, items: &[Decoration]) -> Result<(), Error> {
    imp::set_decorations(path, set, items)
}
/// Replace a file's editor decorations with Markdown hover cards (API 1.16).
/// Requires project.read; the same limits and set ids as [`set_decorations`].
pub fn set_markdown_decorations(path: &str, set: &str, items: &[MarkdownDecoration]) -> Result<(), Error> {
    imp::set_markdown_decorations(path, set, items)
}
/// Replace a file's editor decorations with items that carry their own `#rrggbb` / `#rrggbbaa`
/// foreground and background (API 1.17); an item may leave `style` empty when it has colors.
/// Requires project.read; the same limits and set ids as [`set_decorations`].
pub fn set_styled_decorations(path: &str, set: &str, items: &[StyledDecoration]) -> Result<(), Error> {
    imp::set_styled_decorations(path, set, items)
}
/// Replace a file's editor decorations with items whose Markdown hover cards carry action
/// buttons (API 1.21). Each action runs one of this plugin's declared commands as if from
/// Find Action and closes the card; an undeclared command fails the call.
/// Requires project.read; the same limits and set ids as [`set_decorations`].
pub fn set_actionable_decorations(path: &str, set: &str, items: &[ActionableDecoration]) -> Result<(), Error> {
    imp::set_actionable_decorations(path, set, items)
}
/// Replace a file's editor decorations with short labels drawn over the text at a position
/// (API 1.25), such as jump labels: they cover the characters under them instead of moving
/// them. Each text is one line of 1-8 characters. Requires project.read; the same limits and
/// set ids as [`set_decorations`].
pub fn set_inline_labels(path: &str, set: &str, items: &[InlineLabel]) -> Result<(), Error> {
    imp::set_inline_labels(path, set, items)
}
/// Replace a file's editor decorations with typography overrides (API 1.26). Unset
/// dimensions keep the decoration's normal styling; `size_percent` is 50-200.
/// Requires project.read; the same limits and set ids as [`set_decorations`].
pub fn set_font_decorations(path: &str, set: &str, items: &[FontDecoration]) -> Result<(), Error> {
    imp::set_font_decorations(path, set, items)
}
/// Replace a file's inline labels with typography overrides (API 1.26). The label
/// text uses `font`; the characters under it are unchanged. Requires project.read;
/// the same limits and set ids as [`set_decorations`].
pub fn set_font_labels(path: &str, set: &str, items: &[FontInlineLabel]) -> Result<(), Error> {
    imp::set_font_labels(path, set, items)
}
/// Clear this plugin's editor decoration set in all projects. Requires project.read.
pub fn clear_decorations(set: &str) -> Result<(), Error> {
    imp::clear_decorations(set)
}
/// Set a project-tree badge/style. Requires project.read. Badge is at most two characters.
pub fn set_file_decoration(path: &str, set: &str, item: &FileDecoration) -> Result<(), Error> {
    imp::set_file_decoration(path, set, item)
}
/// Clear this plugin's tree decoration set in all projects. Requires project.read.
pub fn clear_file_decorations(set: &str) -> Result<(), Error> {
    imp::clear_file_decorations(set)
}
/// Show or replace a notice above all text editors of this file (API 1.27, project.read).
/// At most 16 ids, three notices per file, three actions per notice and 256 characters per line.
pub fn set_editor_notice(path: &str, id: &str, notice: &EditorNotice) -> Result<(), Error> {
    imp::set_editor_notice(path, id, notice)
}
/// Clear a notice on one file or, for None, all files (API 1.27, project.read).
pub fn clear_editor_notice(path: Option<&str>, id: &str) -> Result<(), Error> {
    imp::clear_editor_notice(path, id)
}
/// Set a note shown after a file's name in the project tree, replacing this tree set's
/// annotation for the file (API 1.7). One line of at most 200 characters. Requires project.read.
pub fn set_file_note(path: &str, set: &str, note: &str, tooltip: Option<&str>) -> Result<(), Error> {
    imp::set_file_note(path, set, note, tooltip)
}
/// Set a `[[contributes.fileIcons]]` icon for a file or folder in the project tree, replacing
/// this tree set's annotation for the path (API 1.8). Requires project.read.
pub fn set_file_icon(path: &str, set: &str, icon: &str, tooltip: Option<&str>) -> Result<(), Error> {
    imp::set_file_icon(path, set, icon, tooltip)
}
/// Replace all `(path, icon)` entries of a tree icon set at once (API 1.8; at most 10,000 entries).
/// Requires project.read.
pub fn set_file_icons(set: &str, items: &[(String, String)]) -> Result<(), Error> {
    imp::set_file_icons(set, items)
}

/// Starts an owned run configuration in the invoking window. Its id receives run-exited.
pub fn start_run(config: &str, args: &[String], debug: bool) -> Result<String, Error> {
    imp::start_run(config, args, debug)
}
/// Starts an owned run configuration with launch options (API 1.18). Its id receives run-exited.
pub fn start_run_with_options(
    config: &str,
    args: &[String],
    options: &crate::RunStartOptions,
) -> Result<String, Error> {
    imp::start_run_with_options(config, args, options)
}
/// Stops an active run started from one of this plugin's configurations (API 1.21).
pub fn stop_run(id: &str) -> Result<(), Error> {
    imp::stop_run(id)
}
/// Creates or updates a saved run configuration of one of this plugin's own types (API 1.21).
pub fn upsert_run_configuration(draft: &crate::RunConfigDraft) -> Result<String, Error> {
    imp::upsert_run_configuration(draft)
}
/// Opens the Run/Debug Configurations dialog, optionally selecting `config_id` (API 1.21).
pub fn open_edit_configurations(config_id: Option<&str>) -> Result<(), Error> {
    imp::open_edit_configurations(config_id)
}
/// Asks the IDE to asynchronously re-list this plugin's dynamic run configurations (API 1.24).
///
/// Pass `Some(&project)` to target a specific project, or `None` to refresh the invoking
/// window's trusted project (or all matching open trusted projects when called without a window).
/// Because refreshes are asynchronous, newly added configurations are not immediately visible to
/// `start_run` within the same plugin invocation.
pub fn refresh_run_configurations(project: Option<&Project>) -> Result<(), Error> {
    imp::refresh_run_configurations(project.map(|p| &p.inner))
}
/// Opens/reuses a keyed, approved terminal with append-only environment variables.
pub fn open_terminal_session(key: &str, title: &str, cmd: &Command) -> Result<String, Error> {
    imp::open_terminal_session(key, title, cmd)
}
/// [`open_terminal_session`] started in `cwd` (API 1.18): a directory of the window's
/// project relative to its root (`""` is the root), which must exist and stay inside the
/// project. Trust and the approved program stay the project's.
pub fn open_terminal_session_in(key: &str, title: &str, cmd: &Command, cwd: &str) -> Result<String, Error> {
    imp::open_terminal_session_in(key, title, cmd, cwd)
}
/// Writes to this plugin's running keyed terminal in the invoking window.
pub fn write_terminal(key: &str, text: &str) -> Result<(), Error> {
    imp::write_terminal(key, text)
}
/// Opens a content editor through the existing content-tab protocol.
pub fn open_content_tab(tab: &crate::ContentTab) -> Result<(), Error> {
    imp::open_content_tab(tab)
}
/// Opens or focuses a plugin web editor tab declared under `[[contributes.webTabs]]` (API 1.23).
pub fn open_web_tab(tab: &crate::views::WebTab) -> Result<(), Error> {
    imp::open_web_tab(tab)
}
/// Updates an open plugin web tab's title, icon, params, or trailing badge (API 1.23).
pub fn update_web_tab(tab_id: &str, key: &str, patch: &crate::views::WebTabPatch) -> Result<(), Error> {
    imp::update_web_tab(tab_id, key, patch)
}
/// Sets or clears a web tab's trailing badge with optional short pill text/count (API 1.24).
///
/// Pass [`crate::views::TabBadge::None`] (or `text = Some("0")`) to clear; pass `text = None`
/// or `Some("")` for a status dot in `tone`; pass up to 4 non-control characters (digits > 99
/// display as `"99+"`) for a compact pill in `tone`.
pub fn set_web_tab_badge(
    tab_id: &str,
    key: &str,
    tone: crate::views::TabBadge,
    text: Option<&str>,
    tooltip: Option<&str>,
) -> Result<(), Error> {
    imp::set_web_tab_badge(tab_id, key, tone, text, tooltip)
}
/// Closes an open plugin web tab by key in the invoking window (API 1.23).
pub fn close_web_tab(tab_id: &str, key: &str) -> Result<(), Error> {
    imp::close_web_tab(tab_id, key)
}
/// Sends a message to a specific web tab instance `(tab_id, key)` (API 1.23).
pub fn post_tab_message(tab_id: &str, key: &str, message: &str) -> Result<(), Error> {
    imp::post_tab_message(tab_id, key, message)
}
/// Replies to a content-tab-action event in its originating window.
pub fn reply_content_tab(request: &str, reply: &crate::ContentTabReply) -> Result<(), Error> {
    imp::reply_content_tab(request, reply)
}
/// API 1.24: open an immutable file comparison with inline discussions. Use a key
/// that identifies the review revision. The path is display data, never read from disk.
pub fn open_review_diff(
    diff: &crate::FileDiff,
    key: &str,
    path: &str,
    review: &crate::DiffReview,
) -> Result<(), Error> {
    imp::open_review_diff(diff, key, path, review)
}

/// API 1.25: [`open_review_diff`] with the viewer scrolled to zero-based `line` of `side`,
/// as a review plugin does when opening a file for a comment on that line. A line past the
/// end shows that side's last line.
pub fn open_review_diff_at(
    diff: &crate::FileDiff,
    key: &str,
    path: &str,
    review: &crate::DiffReview,
    line: u32,
    side: crate::ReviewSide,
) -> Result<(), Error> {
    imp::open_review_diff_at(diff, key, path, review, line, side)
}

/// Answer [Event::diff_review_action](crate::Event::diff_review_action) once, with the
/// complete new snapshot or a user-facing error that leaves the draft editable.
pub fn reply_diff_review(request: &str, reply: Result<&crate::DiffReview, &str>) -> Result<(), Error> {
    imp::reply_diff_review(request, reply)
}

/// API 1.7: opens two texts in the invoking window's diff viewer; `file_name` picks the
/// syntax highlighting.
pub fn open_diff(diff: &crate::ContentDiff, file_name: Option<&str>) -> Result<(), Error> {
    imp::open_diff(diff, file_name)
}
/// API 1.10: like [`open_diff`] for a file missing on one side (`None`: added or deleted); the
/// diff viewer shows the other side alone. Both sides `None` is `Error::Invalid`.
pub fn open_file_diff(diff: &crate::FileDiff, file_name: Option<&str>) -> Result<(), Error> {
    imp::open_file_diff(diff, file_name)
}
/// API 1.24: [`open_file_diff`] with the viewer scrolled to zero-based `line` of `side`, as a
/// review plugin does for a comment on that line. A line past the end shows that side's last line.
pub fn open_file_diff_at(
    diff: &crate::FileDiff,
    file_name: Option<&str>,
    line: u32,
    side: crate::ReviewSide,
) -> Result<(), Error> {
    imp::open_file_diff_at(diff, file_name, line, side)
}

/// Opens the IDE's comparison of two full commit IDs (API 1.21): a tab of the Compare tool
/// window with the changed-file tree, as Compare Versions in the Git Log does. Requires
/// `vcs.read` and a trusted project window; the repository must be a mapped Git root.
pub fn open_revision_comparison(comparison: &RevisionComparison) -> Result<(), Error> {
    imp::open_revision_comparison(comparison)
}

/// Registers/replaces a read-only project target. Requires the program's process grant.
pub fn register_run_target(project: &Project, target: &crate::PluginRunTarget) -> Result<(), Error> {
    imp::register_run_target(&project.inner, target)
}
/// Registers a target with per-command working-directory control (API 1.5).
/// Requires the same process grant and project trust as register_run_target.
pub fn register_run_target_with_overrides(
    project: &Project,
    target: &crate::PluginRunTargetWithOverrides,
) -> Result<(), Error> {
    imp::register_run_target_with_overrides(&project.inner, target)
}
/// Withdraws a target owned by this plugin.
pub fn unregister_run_target(project: &Project, id: &str) {
    imp::unregister_run_target(&project.inner, id);
}

/// Notify MCP clients after a runtime change to tool visibility. Settings invalidate automatically.
pub fn mcp_tools_changed() {
    imp::mcp_tools_changed()
}

/// Stdio bridge argv for the invoking project, none while the built-in MCP server is off.
pub fn mcp_stdio_command() -> Option<Vec<String>> {
    imp::mcp_stdio_command()
}

/// What other plugins contributed to `point`, an extension point this plugin
/// declares in `[[extension-points]]`, in the order those plugins started.
/// `Error::Denied` for another plugin's point, `Error::NotFound` while no
/// running plugin declares it. Contributions change when plugins are enabled,
/// disabled, updated or reloaded: subscribe to `EventKind::ExtensionsChanged`
/// to refresh what was derived from them. Needs `engines.openidea = "^1.4"`.
pub fn extension_contributions(point: &str) -> Result<Vec<crate::Contribution>, Error> {
    imp::extension_contributions(point)
}

/// Fork a recorded native agent session into a new task in the open project,
/// returning the new task id (API 1.18). Requires the `agents` capability and an
/// invoking window. The session must belong to that window's project and have
/// been recorded in `cwd`; the host builds the fork invocation and names the
/// fork's session id for claude (codex assigns its own). `agent` is a
/// native provider (`claude` or `codex`). The new task's first turn continues the
/// recording as the agent's own fork. Needs `engines.openidea = "^1.18"`.
pub fn fork_agent_session(agent: &str, session_id: &str, cwd: &str) -> Result<String, Error> {
    imp::fork_agent_session(agent, session_id, cwd)
}
/// Start a new agent task in the invoking window's project, returning its id (API 1.21).
/// Requires the `agents` capability and an invoking window. The host does NOT send the
/// prompt: the task opens in the Agents window with the provider selected and the prompt
/// in its message field, focused, for the user to review and send. With `fork`, the
/// recorded session is validated and continued exactly as [`fork_agent_session`] does;
/// the host builds the invocation, so a plugin never supplies the agent's command line.
/// Without `fork`, the prompt must be non-empty.
/// Needs `engines.openidea = "^1.21"`.
pub fn start_agent_task(task: &NewTask) -> Result<String, Error> {
    imp::start_agent_task(task)
}
/// Returns the latest usage-limit windows reported by `provider` in a session for the
/// configured account (API 1.24). Requires the `agents.limits` capability. The host does
/// not poll upstream quota endpoints; an empty list is returned when the agent has not
/// reported limits, is signed out, or has none.
/// Needs `engines.openidea = "^1.24"`.
pub fn agent_usage_limits(provider: &str) -> Result<Vec<AgentUsageLimit>, Error> {
    imp::agent_usage_limits(provider)
}
