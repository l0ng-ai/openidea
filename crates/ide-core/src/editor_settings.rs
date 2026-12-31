//! Settings › Editor sub-structures (IDEA's Editor group: General and its
//! sub-pages, Code Editing, Color Scheme, Code Style, File Encodings). The
//! top-level `EditorSettings` lives in `settings.rs` and embeds these.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// Editor › General (mouse, scrolling, soft wraps, virtual space, saving).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct EditorGeneralSettings {
    /// Change font size with ⌘ + mouse wheel.
    pub wheel_zoom: bool,
    /// Scope of ⌘ + mouse wheel font zoom: `active` editor | `all` editors.
    pub wheel_zoom_scope: String,
    /// Plain double-click selection: `word`, `lineContent`, or `entireLine`.
    // Line modes apply only beyond the last nonblank character.
    pub double_click_selection: String,
    pub markdown_image_folder: String,
    pub markdown_image_name_pattern: String,
    /// Drag-and-drop of selected text inside the editor.
    pub drag_and_drop: bool,
    /// When the caret moves out of view: `minimize` scrolling | `center` the caret line.
    pub caret_scroll: String,
    /// Lines kept visible above and below the caret when it is scrolled into view.
    pub vertical_scroll_offset: u32,
    /// Word boundaries the caret stops at when moving by words: `current` | `neighbor` (next/previous) |
    /// `start` | `end` | `both`.
    pub word_move_stops: String,
    /// Glob patterns (`;`-separated) of files soft-wrapped when `editor.softWrap` is on.
    pub soft_wrap_files: String,
    /// Wrapped parts keep the original line's indent.
    pub soft_wrap_indent: bool,
    /// Show virtual space at the file bottom.
    pub scroll_past_end: bool,
    /// Remove trailing spaces on save from: `modified` lines | `all` lines.
    pub strip_trailing_scope: String,
    /// Keep trailing spaces on the caret line when stripping.
    pub keep_trailing_on_caret_line: bool,
    pub remove_trailing_blank_lines: bool,
    /// Copy as rich text (HTML with syntax colours) by default.
    pub rich_text_copy: bool,
    /// Gutter › Highlight modified lines in the gutter: the VCS change bars next to the line numbers.
    pub highlight_modified_lines: bool,
    /// Gutter › Highlight modified lines in error stripe on the scrollbar (with `highlight_modified_lines`).
    pub highlight_modified_lines_in_scrollbar: bool,
}

impl Default for EditorGeneralSettings {
    fn default() -> Self {
        Self {
            wheel_zoom: false,
            wheel_zoom_scope: "active".into(),
            double_click_selection: "word".into(),
            markdown_image_folder: "assets".into(),
            markdown_image_name_pattern: "image-{timestamp}".into(),
            drag_and_drop: true,
            caret_scroll: "minimize".into(),
            vertical_scroll_offset: 0,
            word_move_stops: "current".into(),
            soft_wrap_files: "*.md; *.txt; *.rst; *.adoc".into(),
            soft_wrap_indent: true,
            scroll_past_end: false,
            strip_trailing_scope: "modified".into(),
            keep_trailing_on_caret_line: true,
            remove_trailing_blank_lines: false,
            rich_text_copy: true,
            highlight_modified_lines: true,
            highlight_modified_lines_in_scrollbar: true,
        }
    }
}

/// Editor › General › Appearance.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct EditorAppearanceSettings {
    pub caret_blinking: bool,
    /// Blink period in ms.
    pub caret_blink_period: u32,
    /// Fade the caret in and out instead of toggling it; rounds its corners.
    pub smooth_caret_blinking: bool,
    pub block_caret: bool,
    /// Animate the caret between positions when it is moved.
    pub smooth_caret_movement: bool,
    /// Smooth caret movement curve: `snappy` | `gliding`.
    pub caret_movement_style: String,
    pub line_numbers: bool,
    /// Gutter numbering: `absolute` | `relative` | `hybrid` (absolute on the caret line, distances elsewhere).
    pub line_number_mode: String,
    pub method_separators: bool,
    /// Paint color values in style sheets with their own color behind the text.
    pub color_preview_background: bool,
    /// Sub-options of `editor.showWhitespace`.
    pub whitespace_leading: bool,
    pub whitespace_inner: bool,
    pub whitespace_trailing: bool,
    pub indent_guides: bool,
    /// Colour indent guides by depth (`--syn-rainbow-*`), while `indent_guides` is on.
    pub rainbow_indent_guides: bool,
    /// Also tint each indent level's whitespace in its rainbow colour, while `rainbow_indent_guides` is on.
    pub rainbow_indent_guides_fill: bool,
    /// Right margin and visual guides from Code Style.
    pub hard_wrap_guides: bool,
    pub intention_bulb: bool,
    /// The Send to Agent button at the end of a selection.
    pub agent_selection_button: bool,
    /// Draw doc comments (Javadoc, KDoc, JSDoc, rustdoc) as rendered documentation
    /// instead of their source, as IDEA's option of the same name. View › Active
    /// Editor › Render Documentation Comments overrides this for one editor.
    pub render_doc_comments: bool,
    /// Distraction Free Mode: width of the centred text column, in characters.
    pub distraction_free_width: u32,
}

impl Default for EditorAppearanceSettings {
    fn default() -> Self {
        Self {
            caret_blinking: true,
            caret_blink_period: 500,
            smooth_caret_blinking: false,
            block_caret: false,
            smooth_caret_movement: false,
            caret_movement_style: "snappy".into(),
            line_numbers: true,
            line_number_mode: "absolute".into(),
            method_separators: false,
            color_preview_background: false,
            whitespace_leading: true,
            whitespace_inner: true,
            whitespace_trailing: true,
            indent_guides: true,
            rainbow_indent_guides: false,
            rainbow_indent_guides_fill: false,
            hard_wrap_guides: true,
            intention_bulb: true,
            agent_selection_button: true,
            render_doc_comments: false,
            distraction_free_width: 80,
        }
    }
}

/// Editor › General › Breadcrumbs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct BreadcrumbsSettings {
    pub show: bool,
    /// `top` | `bottom` of the editor.
    pub placement: String,
    /// Language ids breadcrumbs are turned off for.
    pub disabled_languages: Vec<String>,
}

impl Default for BreadcrumbsSettings {
    fn default() -> Self {
        Self { show: true, placement: "bottom".into(), disabled_languages: Vec::new() }
    }
}

/// Editor › General › Code Completion.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CompletionSettings {
    pub match_case: bool,
    /// `first` letter only | `all` letters.
    pub case_sensitivity: String,
    /// Show suggestions as you type.
    pub auto_popup: bool,
    /// Insert the selected suggestion by pressing space, dot, or other context-dependent keys.
    pub insert_on_special_keys: bool,
    /// Insert a sole suggestion of explicit (⌃Space) completion right away.
    pub auto_insert_single: bool,
    /// Sort suggestions by name instead of relevance.
    pub sort_alphabetically: bool,
    /// Add `()` after function and method suggestions.
    pub insert_parentheses: bool,
    pub show_documentation: bool,
    pub documentation_delay: u32,
    pub parameter_info: bool,
    pub parameter_info_delay: u32,
    /// Parameter Info › Show full method signatures: the method name and return type along with the parameters.
    pub show_full_method_signatures: bool,
}

impl Default for CompletionSettings {
    fn default() -> Self {
        Self {
            match_case: true,
            case_sensitivity: "first".into(),
            auto_popup: true,
            insert_on_special_keys: false,
            auto_insert_single: true,
            sort_alphabetically: false,
            insert_parentheses: true,
            show_documentation: false,
            documentation_delay: 500,
            parameter_info: true,
            parameter_info_delay: 1000,
            show_full_method_signatures: false,
        }
    }
}

/// Editor › General › Auto Import (LSP code actions).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AutoImportSettings {
    pub add_unambiguous: bool,
    pub optimize_on_the_fly: bool,
    pub imports_on_paste: ImportsOnPaste,
    /// Python: show the import popup while the caret is on an unresolved name.
    pub show_import_popup: bool,
    /// Python: rank the preferred import statement first when a server offers both styles.
    pub preferred_import_style: PreferredImportStyle,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ImportsOnPaste {
    #[default]
    Ask,
    Always,
    Never,
}

/// PyCharm's Python preferred import style: `from <module> import <name>` or `import <module>.<name>`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PreferredImportStyle {
    #[default]
    From,
    Import,
}

/// Editor › General › Code Folding.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct FoldingSettings {
    pub show_outline: bool,
    pub show_bottom_arrows: bool,
    pub outline_visibility: FoldingOutlineVisibility,
    pub file_header: bool,
    pub imports: bool,
    pub doc_comments: bool,
    pub method_bodies: bool,
    pub go_short_blocks: bool,
}

impl Default for FoldingSettings {
    fn default() -> Self {
        Self {
            show_outline: true,
            show_bottom_arrows: true,
            outline_visibility: FoldingOutlineVisibility::Hover,
            file_header: true,
            imports: true,
            doc_comments: false,
            method_bodies: false,
            go_short_blocks: true,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FoldingOutlineVisibility {
    #[default]
    Hover,
    Always,
}

/// Editor › General › Editor Tabs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct EditorTabsSettings {
    /// `top` | `bottom` | `none`.
    pub placement: String,
    /// With `placement` left or right: each module's tabs together, under the module's name.
    pub group_by_module: bool,
    pub multiple_rows: bool,
    /// One row that doesn't fit: `scroll` the tabs panel | `squeeze` the tabs.
    pub one_row_overflow: String,
    pub pinned_separate_row: bool,
    /// Tab titles in the small UI font.
    pub small_labels: bool,
    pub show_file_icon: bool,
    pub show_extension: bool,
    pub show_directory_for_non_unique: bool,
    /// Mark modified tabs with an asterisk.
    pub mark_modified: bool,
    pub show_full_path_on_hover: bool,
    pub show_close_button: bool,
    /// `right` | `left` (with `show_close_button`).
    pub close_button_position: String,
    pub sort_alphabetically: bool,
    pub preview_tab: bool,
    pub open_at_end: bool,
    pub tab_limit: u32,
    /// When the limit is reached close `unchanged` (non-modified) tabs first, or the `lru` one.
    pub closing_policy: String,
    /// When the current tab is closed activate the `left` | `right` | `mru` tab.
    pub activate_on_close: String,
}

impl Default for EditorTabsSettings {
    fn default() -> Self {
        Self {
            placement: "top".into(),
            group_by_module: false,
            multiple_rows: false,
            one_row_overflow: "scroll".into(),
            pinned_separate_row: false,
            small_labels: false,
            show_file_icon: true,
            show_extension: true,
            show_directory_for_non_unique: true,
            mark_modified: false,
            show_full_path_on_hover: true,
            show_close_button: true,
            close_button_position: "right".into(),
            sort_alphabetically: false,
            preview_tab: false,
            open_at_end: false,
            tab_limit: 30,
            closing_policy: "lru".into(),
            activate_on_close: "left".into(),
        }
    }
}

/// Editor › General › Smart Keys.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SmartKeysSettings {
    /// Home moves caret to first non-whitespace character.
    pub smart_home: bool,
    /// End on blank line moves caret to indent position.
    pub end_on_blank_line: bool,
    /// Use "CamelHumps" words.
    pub camel_humps: bool,
    pub pair_brackets: bool,
    pub pair_quotes: bool,
    pub surround_selection: bool,
    pub tab_out_of_pair: bool,
    /// A `;` typed before the closing `)` of a statement goes to the end of the statement.
    pub semicolon_at_statement_end: bool,
    /// Simultaneous `<tag></tag>` editing: renaming a tag renames its matching tag.
    pub simultaneous_tag_editing: bool,
    /// Reformat a multi-line block when typing its closing `}`.
    pub reformat_block_on_typing_brace: bool,
    /// Reformat on paste: `none` | `indentBlock` | `indentEachLine`.
    pub reformat_on_paste: String,
    /// Advanced Settings: Copy/Cut without a selection copies the whole caret lines.
    pub copy_line_when_no_selection: bool,
    /// Advanced Settings: Copy selects the lines copied without a selection.
    pub select_copied_line: bool,
    /// Advanced Settings: linewise paste `above` the caret | `caret` | `trim` at mid-line.
    pub line_paste_mode: String,
    pub escape_on_paste: bool,
    /// JavaScript: typing `${` in a quoted string turns it into a template string.
    pub template_string_on_brace: bool,
    pub smart_indent: bool,
    /// Enter › Insert documentation comment stub: Enter after `/**` closes the comment.
    pub insert_doc_stub: bool,
    /// JavaDoc › Automatically insert closing tag: typing `<b>` in a Javadoc comment adds `</b>`.
    pub close_javadoc_tags: bool,
    /// Ruby: `#` typed in a string that interpolates starts `#{}`.
    pub ruby_interpolation_on_hash: bool,
    /// JSON › Insert missing comma on Enter: Enter after a property adds the comma it lacks.
    pub json_comma_on_enter: bool,
    /// JSON › Automatically add quotes to property names when typing ':'.
    pub json_quote_names: bool,
    /// Python › Insert 'self' when defining a method: `(` after a method's name adds `self` or `cls`.
    pub insert_python_self: bool,
    /// Markdown › Use Tab/Shift+Tab to navigate table cells.
    pub markdown_table_navigation: bool,
    /// YAML › Auto expand key sequences upon paste: `a.b.c` becomes nested keys.
    pub yaml_expand_keys_on_paste: bool,
    /// Python › Use parentheses instead of backslashes for breaking lines: Enter inside an expression parenthesizes it.
    pub parenthesize_python_on_enter: bool,
    /// Backspace › Unindent: `autoindent` (proper indent position) | `nearest` indent position | `none`.
    pub backspace_unindent: String,
    /// The styles Cycle Identifier Case goes through.
    pub cycle_case: CycleCaseSettings,
}

/// Editor › General › Smart Keys › Cycle Identifier Case: the styles the action goes through.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CycleCaseSettings {
    /// `snake_case`
    pub snake: bool,
    /// `SCREAMING_SNAKE_CASE`
    pub screaming: bool,
    /// `kebab-case`
    pub kebab: bool,
    /// `camelCase`
    pub camel: bool,
    /// `PascalCase`
    pub pascal: bool,
}

impl Default for CycleCaseSettings {
    fn default() -> Self {
        Self { snake: true, screaming: true, kebab: true, camel: true, pascal: true }
    }
}

impl Default for SmartKeysSettings {
    fn default() -> Self {
        Self {
            smart_home: true,
            end_on_blank_line: false,
            camel_humps: false,
            pair_brackets: true,
            pair_quotes: true,
            surround_selection: true,
            tab_out_of_pair: true,
            semicolon_at_statement_end: true,
            simultaneous_tag_editing: true,
            reformat_block_on_typing_brace: true,
            reformat_on_paste: "indentEachLine".into(),
            copy_line_when_no_selection: true,
            select_copied_line: true,
            line_paste_mode: "above".into(),
            escape_on_paste: true,
            template_string_on_brace: true,
            smart_indent: true,
            insert_doc_stub: true,
            close_javadoc_tags: true,
            ruby_interpolation_on_hash: false,
            json_comma_on_enter: true,
            json_quote_names: true,
            insert_python_self: true,
            markdown_table_navigation: true,
            yaml_expand_keys_on_paste: true,
            parenthesize_python_on_enter: true,
            backspace_unindent: "autoindent".into(),
            cycle_case: CycleCaseSettings::default(),
        }
    }
}

/// Editor › Code Editing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CodeEditingSettings {
    /// Highlight usages of element at caret.
    pub highlight_usages: bool,
    pub highlight_braces: bool,
    /// Highlight other occurrences of the selected text.
    pub highlight_selection: bool,
    pub quick_doc_on_hover: bool,
    pub quick_doc_delay: u32,
    /// Next / previous error goes to errors only (skips warnings).
    pub next_error_errors_only: bool,
    /// Show the diagnostic producer and rule code beneath each message in editor hover tooltips.
    pub show_diagnostic_source_on_hover: bool,
    pub sticky_lines_max: u32,
    pub sticky_lines_disabled_languages: Vec<String>,
}

impl Default for CodeEditingSettings {
    fn default() -> Self {
        Self {
            highlight_usages: true,
            highlight_braces: true,
            highlight_selection: true,
            quick_doc_on_hover: true,
            quick_doc_delay: 500,
            next_error_errors_only: true,
            show_diagnostic_source_on_hover: true,
            sticky_lines_max: 5,
            sticky_lines_disabled_languages: Vec::new(),
        }
    }
}

/// Editor › Inlay Hints.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct InlayHintsSettings {
    pub types: bool,
    /// Inferred variable and field types from the JavaScript and TypeScript servers (on, as in WebStorm).
    pub js_ts_types: bool,
    pub parameters: bool,
    /// Hints of other kinds (chaining, closing labels…).
    pub other: bool,
    /// The Dart server's closing labels (`// Column` after a widget's closing bracket).
    pub closing_labels: bool,
    pub disabled_languages: Vec<String>,
    /// Code vision as a whole (usages, author and language-server lenses); the switches below apply while it is on.
    pub code_vision: bool,
    /// Code vision: usages above declarations.
    pub code_vision_usages: bool,
    /// Code vision: counts of inheritors, implementations and overrides above declarations.
    pub code_vision_inheritors: bool,
    /// Code vision: last author of a declaration (VCS blame) beside its usages.
    pub code_vision_author: bool,
    /// Code vision: "no usages" on declarations nothing uses (IDEA shows it; clicking searches everywhere).
    pub code_vision_no_usages: bool,
    /// Code vision: where the usages go, above the declaration or at the end of its line.
    pub code_vision_usages_position: CodeVisionPosition,
    /// Code vision: where the inheritors count goes, above the declaration or at the end of its line.
    pub code_vision_inheritors_position: CodeVisionPosition,
    /// Code vision: where the author goes, above the declaration or at the end of its line.
    pub code_vision_author_position: CodeVisionPosition,
}

/// Editor › Inlay Hints › Code Vision position (IDEA's "Default position for metrics").
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum CodeVisionPosition {
    /// A row of its own above the declaration.
    #[default]
    Top,
    /// After the end of the declaration's first line.
    Right,
}

impl Default for InlayHintsSettings {
    fn default() -> Self {
        Self {
            types: true,
            js_ts_types: true,
            parameters: true,
            other: true,
            closing_labels: true,
            disabled_languages: Vec::new(),
            code_vision: true,
            code_vision_usages: true,
            code_vision_inheritors: true,
            code_vision_author: true,
            code_vision_no_usages: true,
            code_vision_usages_position: CodeVisionPosition::Top,
            code_vision_inheritors_position: CodeVisionPosition::Top,
            code_vision_author_position: CodeVisionPosition::Top,
        }
    }
}

/// Editor › General › Inline Completion: ghost text from language servers that
/// support `textDocument/inlineCompletion` (LSP 3.18).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct InlineCompletionSettings {
    pub enabled: bool,
    /// Ask only once typing has paused for `pause_ms`, instead of right after each change.
    pub only_on_pause: bool,
    pub pause_ms: u32,
    pub disabled_languages: Vec<String>,
}

impl Default for InlineCompletionSettings {
    fn default() -> Self {
        Self { enabled: true, only_on_pause: false, pause_ms: 500, disabled_languages: Vec::new() }
    }
}

/// Editor › Color Scheme override of one text attribute.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct TextAttributesOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub foreground: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    /// `underline` | `boldUnderline` | `boldDotted` | `wave` | `strikeout` | `none`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect_color: Option<String>,
    /// IDEA's `ERROR_STRIPE_COLOR`: the diff overview-lane marker of a change type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_stripe_color: Option<String>,
}

/// Editor › Code Style › <Language> › Tabs and Indents (unset fields inherit).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct LanguageCodeStyle {
    /// Java formatter: `default` | `intellij` | `custom` (other languages ignore it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub formatter: Option<String>,
    /// Eclipse formatter XML; relative paths start at the project root.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub formatter_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub use_tab: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indent: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hard_wrap_at: Option<u32>,
    /// Comment Code › Line comment at first column.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_comment_at_first_column: Option<bool>,
    /// Comment Code › Add a space at line comment start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_comment_add_space: Option<bool>,
    /// PHP: align `=>` in multi-line arrays after formatting (other languages ignore it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_key_value_pairs: Option<bool>,
    /// PHP: align `=` of consecutive assignment statements after formatting.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_consecutive_assignments: Option<bool>,
    /// SQL › Case › Keywords: `upper` | `lower` | `keep` (other languages ignore it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyword_case: Option<String>,
    /// SQL › Case › Identifiers (unquoted names): `upper` | `lower` | `keep`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identifier_case: Option<String>,
    /// SQL › Wrapping: preserve existing breaks and wrap INSERT lists at the margin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_existing_line_breaks: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wrap_columns: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wrap_values: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_columns: Option<bool>,
    /// SQL query layout. Unset fields preserve the original formatter defaults.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subquery_indentation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cte_indentation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closing_parenthesis: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub join_indentation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub select_columns_wrapping: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blank_lines_around_union: Option<String>,
    /// Java: organize imports switches to a wildcard import once this many
    /// classes of one package are used (jdtls `starThreshold`; IDEA's default
    /// 5; unset keeps the language server's default).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class_count_to_use_import_with_star: Option<u32>,
    /// Java: organize imports switches to a wildcard static import once this
    /// many statically imported names are used (jdtls `staticStarThreshold`;
    /// IDEA's default 3; unset keeps the language server's default).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub names_count_to_use_static_import_with_star: Option<u32>,
    /// JavaScript / TypeScript › Punctuation › Semicolons: `ignore` | `insert` | `remove`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub semicolons: Option<String>,
    /// JavaScript / TypeScript › Punctuation › Quotes: `auto` | `single` | `double`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quotes: Option<String>,
    /// JavaScript / TypeScript › Spaces, by tsserver format option (`insertSpaceAfterCommaDelimiter`).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub spaces: BTreeMap<String, bool>,
    /// JavaScript / TypeScript › Imports › Import paths:
    /// `shortest` | `relative` | `non-relative` | `project-relative`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_module_specifier: Option<String>,
    /// JavaScript / TypeScript › Imports › Import path ending: `auto` | `minimal` | `index` | `js`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_module_specifier_ending: Option<String>,
    /// JavaScript / TypeScript › Imports › Do not auto-import from (globs).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub auto_import_file_exclude_patterns: Vec<String>,
    /// JavaScript / TypeScript › Imports › Do not auto-import specifiers matching (regexes).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub auto_import_specifier_exclude_regexes: Vec<String>,
}

/// Editor › Code Style (General tab + per-language overrides).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CodeStyleSettings {
    /// Line separator for new files: `system` | `lf` | `crlf` | `cr`.
    pub line_separator: String,
    pub hard_wrap_at: u32,
    pub visual_guides: Vec<u32>,
    /// Detect and use existing file indents for editing.
    pub detect_indents: bool,
    /// Enable EditorConfig support.
    pub editorconfig: bool,
    pub languages: BTreeMap<String, LanguageCodeStyle>,
    /// Formatter › Do not format: globs (`*.min.js`, `generated/**`) Reformat Code skips.
    pub do_not_format: Vec<String>,
    /// Formatter › Turn formatter on/off with markers in code comments.
    pub formatter_tags_enabled: bool,
    pub formatter_off_tag: String,
    pub formatter_on_tag: String,
    /// The markers are regular expressions.
    pub formatter_tags_regexp: bool,
}

impl Default for CodeStyleSettings {
    fn default() -> Self {
        Self {
            line_separator: "system".into(),
            hard_wrap_at: 120,
            visual_guides: Vec::new(),
            detect_indents: true,
            editorconfig: true,
            languages: BTreeMap::new(),
            do_not_format: Vec::new(),
            formatter_tags_enabled: false,
            formatter_off_tag: "@formatter:off".into(),
            formatter_on_tag: "@formatter:on".into(),
            formatter_tags_regexp: false,
        }
    }
}

/// Editor › File Encodings.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct EncodingSettings {
    /// Fallback for files outside the project that are not valid UTF-8 (WHATWG label).
    pub global: String,
    /// Encoding of new files and fallback for project files that are not valid UTF-8.
    pub project: String,
    /// Fallback for `.properties` files.
    pub properties: String,
    /// Display properties Unicode escapes as characters and save non-ASCII as escapes.
    pub native_to_ascii: bool,
    /// Create UTF-8 files: `never` (no BOM) | `always` (with BOM) | `windows` (with BOM on Windows).
    pub utf8_bom: String,
    /// Encoding (WHATWG label) of a file or of the files in a folder, by its path
    /// relative to the project with `/` separators. The status bar's choice is kept here.
    #[serde(deserialize_with = "labels")]
    #[specta(type = BTreeMap<String, String>)]
    pub mappings: BTreeMap<String, String>,
}

/// A hand-edited entry that is not a label is left out, rather than failing the whole settings file.
fn labels<'de, D: serde::Deserializer<'de>>(d: D) -> Result<BTreeMap<String, String>, D::Error> {
    let serde_json::Value::Object(entries) = serde_json::Value::deserialize(d)? else {
        return Ok(BTreeMap::new());
    };
    Ok(entries
        .into_iter()
        .filter_map(|(path, label)| match label {
            serde_json::Value::String(label) => Some((path, label)),
            _ => None,
        })
        .collect())
}

impl Default for EncodingSettings {
    fn default() -> Self {
        Self {
            global: "utf-8".into(),
            project: "utf-8".into(),
            properties: "iso-8859-1".into(),
            native_to_ascii: false,
            utf8_bom: "never".into(),
            mappings: BTreeMap::new(),
        }
    }
}

#[cfg(test)]
mod general_settings_tests {
    use super::EditorGeneralSettings;

    #[test]
    fn double_click_selection_defaults_to_word_and_round_trips() {
        let old: EditorGeneralSettings = serde_json::from_str(r#"{"wheelZoom":true}"#).unwrap();
        assert_eq!(old.double_click_selection, "word");
        for mode in ["lineContent", "entireLine"] {
            let settings: EditorGeneralSettings =
                serde_json::from_value(serde_json::json!({"doubleClickSelection": mode})).unwrap();
            assert_eq!(serde_json::to_value(settings).unwrap()["doubleClickSelection"], mode);
        }
    }
}

#[cfg(test)]
mod completion_settings_tests {
    use super::CompletionSettings;

    #[test]
    fn show_full_method_signatures_is_kept_from_settings() {
        let settings: CompletionSettings =
            serde_json::from_str(r#"{"parameterInfo":true,"showFullMethodSignatures":true}"#).unwrap();
        assert!(settings.parameter_info);
        assert!(settings.show_full_method_signatures);

        let without: CompletionSettings = serde_json::from_str(r#"{}"#).unwrap();
        assert!(!without.show_full_method_signatures);
    }
}

#[cfg(test)]
mod smart_keys_tests {
    use super::SmartKeysSettings;

    #[test]
    fn reformat_block_on_typing_brace_defaults_to_true_for_existing_settings() {
        let settings: SmartKeysSettings = serde_json::from_str(r#"{"pairBrackets":false}"#).unwrap();
        assert!(!settings.pair_brackets);
        assert!(settings.reformat_block_on_typing_brace);

        let disabled: SmartKeysSettings = serde_json::from_str(r#"{"reformatBlockOnTypingBrace":false}"#).unwrap();
        assert!(!disabled.reformat_block_on_typing_brace);
    }
}

#[cfg(test)]
mod encoding_mappings_tests {
    use super::EncodingSettings;

    #[test]
    fn encoding_mappings_keep_the_entries_that_are_labels() {
        let json = serde_json::json!({
            "project": "gbk",
            "mappings": { "src/main/java": "iso-8859-15", "count": 5, "nested": { "a": "utf-8" } },
        });
        let settings: EncodingSettings = serde_json::from_value(json).unwrap();
        assert_eq!(settings.project, "gbk");
        assert_eq!(settings.mappings.into_iter().collect::<Vec<_>>(), [("src/main/java".into(), "iso-8859-15".into())]);
        let not_a_table: EncodingSettings = serde_json::from_value(serde_json::json!({ "mappings": 5 })).unwrap();
        assert!(not_a_table.mappings.is_empty());
        assert!(EncodingSettings::default().mappings.is_empty());
    }
}

#[cfg(test)]
mod auto_import_tests {
    use super::{AutoImportSettings, ImportsOnPaste, PreferredImportStyle};

    #[test]
    fn imports_on_paste_defaults_to_ask_for_existing_settings() {
        let settings: AutoImportSettings = serde_json::from_str(r#"{"addUnambiguous":true}"#).unwrap();
        assert!(settings.add_unambiguous);
        assert_eq!(settings.imports_on_paste, ImportsOnPaste::Ask);
        assert!(!settings.show_import_popup);
        assert_eq!(settings.preferred_import_style, PreferredImportStyle::From);
    }

    #[test]
    fn imports_on_paste_modes_round_trip() {
        for mode in ["ask", "always", "never"] {
            let json = serde_json::json!({ "importsOnPaste": mode });
            let settings: AutoImportSettings = serde_json::from_value(json).unwrap();
            assert_eq!(serde_json::to_value(settings).unwrap()["importsOnPaste"], mode);
        }
    }

    #[test]
    fn python_import_popup_options_round_trip() {
        let json = serde_json::json!({ "showImportPopup": true, "preferredImportStyle": "import" });
        let settings: AutoImportSettings = serde_json::from_value(json).unwrap();
        assert!(settings.show_import_popup);
        assert_eq!(settings.preferred_import_style, PreferredImportStyle::Import);
        let out = serde_json::to_value(settings).unwrap();
        assert_eq!(out["showImportPopup"], true);
        assert_eq!(out["preferredImportStyle"], "import");
        let default_style: AutoImportSettings =
            serde_json::from_value(serde_json::json!({ "preferredImportStyle": "from" })).unwrap();
        assert_eq!(default_style.preferred_import_style, PreferredImportStyle::From);
    }
}

#[cfg(test)]
mod folding_tests {
    use super::{FoldingOutlineVisibility, FoldingSettings};

    #[test]
    fn folding_outline_defaults_to_hover_for_existing_settings() {
        let settings: FoldingSettings = serde_json::from_str(r#"{"showOutline":false}"#).unwrap();
        assert!(!settings.show_outline);
        assert!(settings.show_bottom_arrows);
        assert_eq!(settings.outline_visibility, FoldingOutlineVisibility::Hover);
    }

    #[test]
    fn folding_outline_visibility_round_trips() {
        for mode in ["hover", "always"] {
            let json = serde_json::json!({ "outlineVisibility": mode });
            let settings: FoldingSettings = serde_json::from_value(json).unwrap();
            assert_eq!(serde_json::to_value(settings).unwrap()["outlineVisibility"], mode);
        }
    }
}

#[cfg(test)]
mod inlay_hints_tests {
    use super::InlayHintsSettings;

    #[test]
    fn existing_settings_enable_js_ts_type_hints_by_default() {
        let settings: InlayHintsSettings = serde_json::from_str(r#"{"parameters":false}"#).unwrap();
        assert!(settings.types);
        assert!(settings.js_ts_types);
        assert!(!settings.parameters);
    }
}

#[cfg(test)]
mod sticky_lines_tests {
    use super::CodeEditingSettings;

    #[test]
    fn sticky_lines_language_exclusions_round_trip_and_default_to_empty() {
        let old: CodeEditingSettings = serde_json::from_value(serde_json::json!({"stickyLinesMax": 3})).unwrap();
        assert_eq!(old.sticky_lines_max, 3);
        assert!(old.sticky_lines_disabled_languages.is_empty());
        let json = serde_json::json!(["markdown", "rust"]);
        let saved: CodeEditingSettings =
            serde_json::from_value(serde_json::json!({"stickyLinesDisabledLanguages": json})).unwrap();
        assert_eq!(saved.sticky_lines_disabled_languages, ["markdown", "rust"]);
        assert_eq!(serde_json::to_value(saved).unwrap()["stickyLinesDisabledLanguages"], json);
    }

    #[test]
    fn diagnostic_source_on_hover_defaults_to_true_and_round_trips() {
        let legacy: CodeEditingSettings = serde_json::from_value(serde_json::json!({"quickDocOnHover": true})).unwrap();
        assert!(legacy.show_diagnostic_source_on_hover);
        let hidden: CodeEditingSettings =
            serde_json::from_value(serde_json::json!({"showDiagnosticSourceOnHover": false})).unwrap();
        assert!(!hidden.show_diagnostic_source_on_hover);
        let serialized = serde_json::to_value(&hidden).unwrap();
        assert_eq!(serialized["showDiagnosticSourceOnHover"], false);
    }
}

#[cfg(test)]
mod sql_wrapping_tests {
    use super::LanguageCodeStyle;
    use serde_json::json;

    #[test]
    fn sql_wrapping_round_trips_without_rewriting_old_styles() {
        for style in [
            json!({"keywordCase": "lower", "hardWrapAt": 90}),
            json!({"keepExistingLineBreaks": true, "wrapColumns": true, "wrapValues": false,
                   "alignColumns": false, "hardWrapAt": 80}),
            json!({"subqueryIndentation": "indent", "cteIndentation": "indent", "indent": 4,
                   "closingParenthesis": "parent", "joinIndentation": "from",
                   "selectColumnsWrapping": "ifLong", "blankLinesAroundUnion": "preserve"}),
        ] {
            let decoded: LanguageCodeStyle = serde_json::from_value(style.clone()).unwrap();
            assert_eq!(serde_json::to_value(decoded).unwrap(), style);
        }
    }
}
