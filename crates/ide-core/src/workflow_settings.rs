//! Settings of IDEA's Version Control, Build, Execution, Deployment and Tools
//! groups. The fields hang off `Settings` in `settings.rs`.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// Version Control (main page) and its sub-pages.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct VcsSettings {
    /// Colour folders that contain changed files (project tree, tabs).
    pub show_dirty_directories: bool,
    pub create_changelists_automatically: bool,
    /// Diffs the user opens show in an editor tab; off, in a separate window.
    pub diff_as_editor_tab: bool,
    /// The plugin whose `[[contributes.mergeEditor]]` resolves conflicts; empty for the
    /// built-in merge editor, which also opens while that plugin is not enabled.
    pub merge_editor: String,
    /// Stop file history (Show History) after `history_limit` commits.
    pub limit_history: bool,
    pub history_limit: u32,
    pub git: GitSettings,
    pub commit: CommitSettings,
    pub confirmation: VcsConfirmationSettings,
    pub shelf: ShelfSettings,
    /// Issue Navigation: commit-message patterns turned into links.
    pub issue_navigation: Vec<IssueLink>,
    /// Directory Mappings: repository roots added to or excluded from the detected ones.
    pub mappings: VcsMappings,
    /// Settings › Version Control › GitHub: per-project GitHub CLI account selection.
    pub github: GithubSettings,
    /// Settings › Version Control › Subversion.
    pub svn: SvnSettings,
}

/// Settings › Version Control › Subversion (`vcs.svn`).
/// Branch and tag URL layout configured for one Subversion repository.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SvnBranchConfig {
    /// Trunk URL (e.g. `https://svn.example.com/repos/project/trunk`).
    pub trunk_url: String,
    /// Folders holding branches/tags (e.g. `["https://svn.example.com/repos/project/branches"]`).
    pub branch_locations: Vec<String>,
}

/// Settings › Version Control › Subversion (`vcs.svn`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SvnSettings {
    /// Path to the svn executable; empty = auto-detect.
    pub executable: String,
    /// Run svn as if in a terminal: its password, passphrase and certificate prompts open
    /// dialogs. Off, svn runs with `--non-interactive` and a rejected login asks once.
    pub interactive: bool,
    /// Pass `--config-dir config_dir` to every svn command.
    pub use_custom_config_dir: bool,
    pub config_dir: String,
    /// Configured trunk/branch locations keyed by normalized repository root URL or WC root.
    pub branch_configurations: std::collections::BTreeMap<String, SvnBranchConfig>,
    /// Get from VCS › Subversion's repository locations (IntelliJ's `SvnApplicationSettings`
    /// checkout URLs), newest first. Global only.
    pub checkout_urls: Vec<String>,
    /// URLs typed into New Repository Location / Edit Location URL, newest first (at most 20).
    /// Global only.
    pub typed_urls: Vec<String>,
}

impl Default for SvnSettings {
    /// Interactive except on Windows: svn there asks on the console, which an IDE's child
    /// process has hidden, so a prompt could not be answered (not verified on Windows yet).
    fn default() -> Self {
        Self {
            executable: String::new(),
            interactive: !cfg!(windows),
            use_custom_config_dir: false,
            config_dir: String::new(),
            branch_configurations: std::collections::BTreeMap::new(),
            checkout_urls: Vec::new(),
            typed_urls: Vec::new(),
        }
    }
}

/// Settings › Version Control › GitHub (`vcs.github`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GithubSettings {
    /// GitHub CLI (`gh`) account login on `github.com` explicitly chosen for this project.
    /// Empty means automatic (`gh`'s own active account, with no `GH_TOKEN` injected).
    pub account: String,
}

/// Directory Mappings on top of repository detection. Paths are relative to the project
/// root (`.` for the root itself) or absolute outside it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct VcsMappings {
    /// Detected repositories the IDE leaves alone: no Git or Commit integration, files stay.
    pub excluded: Vec<String>,
    /// Repository roots detection does not reach (outside the project, or deeper).
    pub added: Vec<String>,
}

impl VcsMappings {
    pub fn is_empty(&self) -> bool {
        self.excluded.is_empty() && self.added.is_empty()
    }

    /// `path` resolved against `project_root`.
    pub fn resolve(project_root: &std::path::Path, path: &str) -> std::path::PathBuf {
        match path {
            "" | "." => project_root.to_path_buf(),
            p if std::path::Path::new(p).is_absolute() => p.into(),
            p => project_root.join(p),
        }
    }
}

impl Default for VcsSettings {
    fn default() -> Self {
        Self {
            // IDEA's VcsConfiguration.SHOW_DIRTY_RECURSIVELY is off by default.
            show_dirty_directories: false,
            create_changelists_automatically: false,
            diff_as_editor_tab: true,
            merge_editor: String::new(),
            limit_history: true,
            history_limit: 1000,
            git: GitSettings::default(),
            commit: CommitSettings::default(),
            confirmation: VcsConfirmationSettings::default(),
            shelf: ShelfSettings::default(),
            issue_navigation: Vec::new(),
            mappings: VcsMappings::default(),
            github: GithubSettings::default(),
            svn: SvnSettings::default(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EmptyCherryPickAction {
    #[default]
    Skip,
    CreateEmpty,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum StashDiffTarget {
    #[default]
    Local,
    Parent,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum GitSaveChangesPolicy {
    #[default]
    Shelve,
    Stash,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FetchTagsMode {
    #[default]
    Auto,
    Sync,
    Always,
    Never,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum GitAnnotateMovement {
    #[default]
    None,
    WithinFile,
    AcrossFiles,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GitAnnotateSettings {
    pub ignore_whitespace: bool,
    pub movement: GitAnnotateMovement,
}

impl Default for GitAnnotateSettings {
    fn default() -> Self {
        Self { ignore_whitespace: true, movement: GitAnnotateMovement::None }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct GitSettings {
    /// Git integration on: off, the IDE finds no repositories and runs no git at all
    /// (no status, log, blame, fetch, clone or agent worktrees), and hides its Git UI.
    pub enabled: bool,
    pub annotate: GitAnnotateSettings,
    /// Show blame after the current editor line.
    pub inline_blame: bool,
    /// A click (or Enter / Space) on the inline blame label opens its commit; off, the
    /// label is plain text and a click on it places the caret as past the line end.
    pub inline_blame_clickable: bool,
    pub show_branch_in_project_view: bool,
    /// Also show incoming/outgoing commit counts and the working-tree marker beside the branch.
    pub show_sync_details_in_project_view: bool,
    /// Count untracked files in the Project view's working-tree marker.
    pub include_untracked_in_project_view: bool,
    /// Branch operations from the branches popup act on every repository of the project.
    pub sync_branch_operations: bool,
    /// Path to the git executable; empty = auto-detect.
    pub executable: String,
    /// Clone all submodules along with the root repository.
    pub clone_submodules: bool,
    /// Default of Update Project: `merge` | `rebase`.
    pub update_method: String,
    /// Where Git operations keep local changes temporarily.
    pub save_changes_policy: GitSaveChangesPolicy,
    /// Push rejected (non-fast-forward): update the branch and push again.
    pub auto_update_on_push_rejected: bool,
    pub warn_crlf: bool,
    pub warn_detached_head: bool,
    /// Background check for incoming commits: `auto` | `always` | `check` | `never`.
    pub incoming_check: String,
    /// Minutes between background checks for incoming commits.
    pub incoming_check_interval: u32,
    /// How an explicit fetch or project update handles remote tags.
    pub fetch_tags_mode: FetchTagsMode,
    /// Branch name globs, `;`/`,`-separated; force push to them is prohibited.
    pub protected_branches: String,
    /// Initial state of Commit Options › Sign-off Commit.
    pub sign_off: bool,
    /// Add Git's origin line when cherry-picking commits from protected remote branches.
    pub add_cherry_pick_origin: bool,
    pub empty_cherry_pick: EmptyCherryPickAction,
    /// Ask before committing files larger than `large_file_mb`.
    pub warn_large_files: bool,
    pub large_file_mb: u32,
    /// Ask before committing names that are invalid on Windows or differ only in case.
    pub warn_bad_file_names: bool,
    /// Commit and Push opens the Push dialog; otherwise it pushes right away.
    pub show_push_dialog: bool,
    /// With `show_push_dialog`: only for commits to protected branches.
    pub push_dialog_only_protected: bool,
    /// Stashes and shelves share one tab.
    pub combine_stash_and_shelf: bool,
    /// What the stash browser compares its saved files against.
    pub stash_diff_target: StashDiffTarget,
    /// The non-modal Commit tool window works on the index: Staged / Unstaged groups,
    /// stage and unstage instead of inclusion checkboxes, and no change lists.
    pub staging_area: bool,
    /// Scan the working tree with `git status` (for file systems whose metadata only
    /// the system git reads correctly) instead of in process.
    pub cli_status: bool,
    /// Dev containers may ask this computer for Git logins, name and email. The desktop's own setting.
    pub share_with_containers: bool,
    /// Project folder → whether its dev container may use this computer's Git logins, as the user answered.
    pub container_logins: std::collections::BTreeMap<String, bool>,
}

impl Default for GitSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            annotate: GitAnnotateSettings::default(),
            inline_blame: false,
            inline_blame_clickable: true,
            show_branch_in_project_view: true,
            show_sync_details_in_project_view: false,
            include_untracked_in_project_view: true,
            sync_branch_operations: true,
            executable: String::new(),
            clone_submodules: true,
            update_method: "merge".into(),
            save_changes_policy: GitSaveChangesPolicy::default(),
            auto_update_on_push_rejected: false,
            warn_crlf: true,
            warn_detached_head: true,
            incoming_check: "check".into(),
            incoming_check_interval: 15,
            fetch_tags_mode: FetchTagsMode::Auto,
            protected_branches: "master; main".into(),
            sign_off: false,
            add_cherry_pick_origin: true,
            empty_cherry_pick: EmptyCherryPickAction::Skip,
            warn_large_files: true,
            large_file_mb: 50,
            warn_bad_file_names: true,
            show_push_dialog: true,
            push_dialog_only_protected: false,
            combine_stash_and_shelf: false,
            stash_diff_target: StashDiffTarget::default(),
            staging_area: false,
            cli_status: false,
            share_with_containers: true,
            container_logins: Default::default(),
        }
    }
}

/// Version Control › Commit: commit checks and commit-message inspections.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CommitSettings {
    /// Commit from the Commit tool window; off = Local Changes in the Git tool
    /// window and a Commit dialog.
    pub non_modal: bool,
    pub include_changes_by_default: bool,
    pub commit_all_when_nothing_staged: bool,
    /// Start with an empty message instead of the last one / the changelist's.
    pub clear_initial_message: bool,
    pub analyze_code: bool,
    pub postpone_slow_checks: bool,
    pub check_todo: bool,
    pub reformat: bool,
    pub optimize_imports: bool,
    pub cleanup: bool,
    /// Apply Ruff's safe lint fixes before composing the commit, independently of formatting.
    pub fix_on_commit: bool,
    /// Apply the fixes `go fix` suggests to Go files before composing the commit.
    pub go_fix: bool,
    pub blank_line_after_subject: bool,
    pub limit_subject: bool,
    pub subject_limit: u32,
    pub limit_body: bool,
    pub body_limit: u32,
    pub show_right_margin: bool,
    pub wrap_at_margin: bool,
    /// Plugin before-commit checks turned off (`<plugin id>/<check id>`); the rest run.
    pub disabled_plugin_checks: Vec<String>,
    /// Double-click / Enter in the changes view: `None` follows the interface (the
    /// Commit tool window opens the diff, Local Changes the source file).
    ///
    /// No `skip_serializing_if`: an unset value must still appear in
    /// `Settings::default()`, or `SettingsStore::set` rejects the key as unknown.
    #[specta(optional)]
    pub double_click_opens_diff: Option<bool>,
    /// Team conventions for Generate Commit Message with Agent, added to its prompt.
    pub agent_instructions: String,
    /// The coding agent Generate Commit Message with Agent uses; empty follows the latest task's agent.
    /// `service:<id>` asks a model of that provider directly, without an agent.
    pub agent: String,
    /// That agent's model for commit messages; empty keeps the model the agent would use.
    /// `<protocol>:<model>` for a provider.
    pub agent_model: String,
    /// That model's thinking level for commit messages; empty keeps the agent's.
    pub agent_effort: String,
    /// Show the Generate Commit Message with Agent button above the commit message.
    pub agent_button: bool,
}

impl Default for CommitSettings {
    fn default() -> Self {
        Self {
            non_modal: true,
            include_changes_by_default: true,
            commit_all_when_nothing_staged: true,
            clear_initial_message: false,
            analyze_code: true,
            postpone_slow_checks: true,
            check_todo: true,
            reformat: false,
            optimize_imports: false,
            cleanup: false,
            fix_on_commit: false,
            go_fix: false,
            blank_line_after_subject: true,
            limit_subject: true,
            subject_limit: 72,
            limit_body: false,
            body_limit: 72,
            show_right_margin: true,
            wrap_at_margin: false,
            disabled_plugin_checks: Vec::new(),
            double_click_opens_diff: None,
            agent_instructions: String::new(),
            agent: String::new(),
            agent_model: String::new(),
            agent_effort: String::new(),
            agent_button: true,
        }
    }
}

/// Version Control › Confirmation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct VcsConfirmationSettings {
    /// `ask` | `silently` | `never`.
    pub on_create: String,
    /// Add files created outside OpenIDEA when `on_create` is `silently`.
    pub apply_to_external_files: bool,
    pub on_delete: String,
    /// Update Project opens its options dialog first.
    pub show_update_options: bool,
    pub confirm_drop_commits: bool,
    /// After a patch is saved: `ask` | `no` | `reveal` (show it in the file manager).
    pub on_patch_created: String,
}

impl Default for VcsConfirmationSettings {
    fn default() -> Self {
        Self {
            on_create: "ask".into(),
            apply_to_external_files: false,
            on_delete: "ask".into(),
            show_update_options: true,
            confirm_drop_commits: true,
            on_patch_created: "ask".into(),
        }
    }
}

/// Tools › Diff & Merge › External Diff Tools: a program that shows two files' differences.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ExternalDiffSettings {
    /// Offer Show Diff in External Tool in diff viewers.
    pub enabled: bool,
    /// The program to start.
    pub path: String,
    /// Its arguments: `%1` the left file, `%2` the right file, `%3` the diff's title.
    pub parameters: String,
}

impl Default for ExternalDiffSettings {
    fn default() -> Self {
        Self { enabled: false, path: String::new(), parameters: "%1 %2 %3".into() }
    }
}

/// Version Control › Shelf.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ShelfSettings {
    /// Initial state of Unshelve's "Remove successfully applied files from the shelf".
    pub remove_applied: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct IssueLink {
    /// Regular expression matched in commit messages.
    pub pattern: String,
    /// Link with `$0` (whole match) / `$1`… (groups) placeholders.
    pub link: String,
}

/// Per-level colours for console log lines: a line whose level is detected
/// (`ERROR`, `WARN`, …) takes the level's colour; ANSI colours the program
/// prints itself win over it. Values are CSS colours, usually scheme tokens.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct LogLevelColors {
    pub enabled: bool,
    pub error: String,
    pub warn: String,
    pub info: String,
    pub debug: String,
    pub trace: String,
}

impl Default for LogLevelColors {
    fn default() -> Self {
        Self {
            enabled: false,
            error: "var(--ansi-red)".into(),
            warn: "var(--ansi-yellow)".into(),
            info: "var(--ansi-green)".into(),
            debug: "var(--ansi-cyan)".into(),
            trace: "var(--ansi-magenta)".into(),
        }
    }
}

/// Database settings: Data Editor and Viewer, Query Execution and SQL Resolution Scopes.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct DatabaseSettings {
    /// Data grids shade every second row (IDEA's Data Editor and Viewer › Alternate row colors).
    pub alternate_row_colors: bool,
    /// Data grids shade numeric cells by value (IDEA's Table Color Mapping).
    #[serde(deserialize_with = "crate::settings::or_default")]
    #[specta(type = TableColorMapping)]
    pub table_color_mapping: TableColorMapping,
    /// The range a value is placed in for Table Color Mapping.
    #[serde(deserialize_with = "crate::settings::or_default")]
    #[specta(type = TableColorMappingScope)]
    pub table_color_mapping_scope: TableColorMappingScope,
    /// Table Color Mapping also shades the cells of boolean columns (IDEA's Color Boolean Columns).
    pub color_boolean_columns: bool,
    /// SQL INSERT and UPDATE exports leave out the columns the database computes from an expression
    /// (IDEA's Skip Computed Columns).
    pub skip_computed_columns: bool,
    /// They also leave out the columns the database fills when no value is given, such as an identity
    /// (IDEA's Skip Generated Columns).
    pub skip_generated_columns: bool,
    /// The delimited formats of the user's own, in menu order (IDEA's Configure CSV Formats).
    pub csv_formats: Vec<CsvFormat>,
    /// A console's result sets show under the statements that produced them, in the editor,
    /// instead of in the output window's result tabs.
    pub in_editor_results: bool,
    /// The tool window that receives SQL query output and plans.
    pub output_destination: DatabaseOutputDestination,
    /// Languages & Frameworks › SQL Resolution Scopes: the data source SQL in a file or folder
    /// resolves against (completion, inspections, navigation), most specific path first.
    pub resolution_scopes: Vec<SqlResolutionScope>,
    pub global_sql_dialect: Option<SqlFileDialect>,
    pub project_sql_dialect: Option<SqlFileDialect>,
    pub sql_dialect_rules: Vec<SqlDialectRule>,
}

impl Default for DatabaseSettings {
    fn default() -> Self {
        Self {
            alternate_row_colors: false,
            table_color_mapping: TableColorMapping::default(),
            table_color_mapping_scope: TableColorMappingScope::default(),
            color_boolean_columns: true,
            skip_computed_columns: true,
            skip_generated_columns: false,
            csv_formats: Vec::new(),
            in_editor_results: false,
            output_destination: DatabaseOutputDestination::default(),
            resolution_scopes: Vec::new(),
            global_sql_dialect: None,
            project_sql_dialect: None,
            sql_dialect_rules: Vec::new(),
        }
    }
}

/// A delimited format that data grids copy and export rows in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CsvFormat {
    /// What a data grid remembers the format by, so that renaming it does not lose the choice.
    pub id: String,
    pub name: String,
    pub value_separator: String,
    /// Ends every row, the last one too.
    pub row_separator: String,
    /// Stands for NULL, never quoted.
    pub null_text: String,
    pub row_prefix: String,
    pub row_suffix: String,
    #[serde(deserialize_with = "crate::settings::or_default")]
    #[specta(type = CsvQuote)]
    pub quote: CsvQuote,
    #[serde(deserialize_with = "crate::settings::or_default")]
    #[specta(type = CsvQuoteEscape)]
    pub quote_escape: CsvQuoteEscape,
    #[serde(deserialize_with = "crate::settings::or_default")]
    #[specta(type = CsvQuoting)]
    pub quoting: CsvQuoting,
    /// The first row holds the column names.
    pub column_header: bool,
    /// The first column holds the row numbers.
    pub row_header: bool,
}

impl Default for CsvFormat {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            value_separator: ",".into(),
            row_separator: "\n".into(),
            null_text: String::new(),
            row_prefix: String::new(),
            row_suffix: String::new(),
            quote: CsvQuote::default(),
            quote_escape: CsvQuoteEscape::default(),
            quoting: CsvQuoting::default(),
            column_header: false,
            row_header: false,
        }
    }
}

/// The character around a quoted value.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
pub enum CsvQuote {
    #[default]
    #[serde(rename = "\"")]
    Double,
    #[serde(rename = "'")]
    Single,
}

/// How a quote inside a quoted value is written.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum CsvQuoteEscape {
    #[default]
    Doubled,
    Backslash,
}

/// Which values are quoted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum CsvQuoting {
    Never,
    /// Those that would not read back as written.
    #[default]
    WhenNeeded,
    Always,
}

/// Table Coloring Options › Table Color Mapping: how data grids shade numeric cells by value. The
/// modes of IDEA's table heatmap, which is off until one is picked.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TableColorMapping {
    #[default]
    Off,
    /// One colour, strongest at the lowest value and faint at the highest.
    Sequential,
    /// Two colours, each strongest at its end of the range and gone at the middle.
    Diverging,
}

/// Table Coloring Options › Options: the range a value is placed in.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TableColorMappingScope {
    /// The value's own column (IDEA's Each Column Independently).
    Column,
    /// All numeric columns of the table (IDEA's Whole Table, its default).
    #[default]
    Table,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SqlFileDialect {
    Generic,
    Oracle,
    Postgres,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SqlDialectRuleKind {
    File,
    Directory,
    Pattern,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SqlDialectRule {
    pub kind: SqlDialectRuleKind,
    #[serde(rename = "match")]
    pub matcher: String,
    pub dialect: Option<SqlFileDialect>,
}

/// Database › Query Output: where SQL results open.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DatabaseOutputDestination {
    #[default]
    DatabaseOutput,
    Services,
}

/// One row of SQL Resolution Scopes.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SqlResolutionScope {
    /// Project-relative file or folder, `/`-separated; empty for the whole project.
    pub path: String,
    /// Data source id.
    pub data_source: String,
    /// Schema unqualified names resolve in; empty for the data source's default.
    pub schema: String,
}

/// Build, Execution, Deployment › Compiler.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct BuildSettings {
    /// When to open the Build tool window: `always` | `onError` | `never`.
    pub open_tool_window: String,
    /// When to focus the Build tool window: `always` | `onError` | `never`.
    pub focus_tool_window: String,
    /// Maximum heap (MB) for the IDE's resident javac server. Unset keeps the project's JVM options.
    #[specta(optional)]
    pub javac_heap_mb: Option<u32>,
    /// JVM options for the IDE's resident javac server, after the project's `.mvn/jvm.config`.
    pub javac_vm_options: String,
    /// Build an Xcode project in the background when xcode-build-server has no build log to read
    /// yet, so cross-file code insight works before the first Run.
    pub xcode_index_build: bool,
    /// Compiler › Java Compiler › Additional command line parameters: extra `javac` arguments
    /// for projects built from their Project Structure.
    pub javac_options: String,
}

impl Default for BuildSettings {
    fn default() -> Self {
        Self {
            open_tool_window: "onError".into(),
            focus_tool_window: "never".into(),
            javac_heap_mb: None,
            javac_vm_options: String::new(),
            xcode_index_build: true,
            javac_options: String::new(),
        }
    }
}

/// Build, Execution, Deployment › Console.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ConsoleSettings {
    pub soft_wrap: bool,
    pub override_buffer: bool,
    pub buffer_kb: u32,
    /// Encoding of process output (`UTF-8`, `windows-1252`, `GBK`…).
    pub encoding: String,
    /// Consecutive lines containing any of these are folded.
    pub fold_patterns: Vec<String>,
    /// Log lines take the colour of their level (Run/Debug consoles).
    pub log_colors: LogLevelColors,
}

impl Default for ConsoleSettings {
    fn default() -> Self {
        Self {
            soft_wrap: false,
            override_buffer: true,
            buffer_kb: 1024,
            encoding: "UTF-8".into(),
            fold_patterns: vec![
                "at java.base/jdk.internal.reflect.".into(),
                "at java.base/java.lang.reflect.Method.invoke".into(),
                "at org.junit.".into(),
                "at node:internal/".into(),
                "<frozen importlib._bootstrap".into(),
            ],
            log_colors: LogLevelColors::default(),
        }
    }
}

/// Whether compiled classes are reloaded into running Java debug sessions after compilation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HotSwapPolicy {
    #[default]
    Ask,
    Always,
    Never,
}

/// Build, Execution, Deployment › Debugger (+ Data Views, Stepping, Python Debugger).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct DebuggerSettings {
    pub show_on_breakpoint: bool,
    pub focus_app_on_breakpoint: bool,
    pub hide_on_termination: bool,
    /// Mute Breakpoints goes off once the last debug session ends.
    pub unmute_on_finish: bool,
    /// A breakpoint or exception hit brings the Debug tool window's Threads & Variables tab to the front.
    pub variables_on_breakpoint: bool,
    pub breakpoints_any_file: bool,
    /// While suspended, hovering the start of a line shows a Run to Cursor button.
    pub run_to_cursor_inlay: bool,
    pub inline_values: bool,
    /// Data Views: list variables by name instead of the adapter's order.
    pub sort_values: bool,
    /// Data Views: leave null elements out of arrays and collections.
    pub hide_null_elements: bool,
    /// Data Views: evaluate watches while the program runs, where the debugger can (JavaScript).
    pub live_watches: bool,
    pub value_tooltip: bool,
    /// While suspended, selecting an expression shows its value.
    pub value_tooltip_on_selection: bool,
    pub value_tooltip_delay: u32,
    /// Stepping: do not step into library code (debugpy `justMyCode`, js-debug `skipFiles`).
    pub skip_library_code: bool,
    /// JavaScript: debugging a dev server (`vite`, `next dev`) also opens its page in a browser session.
    pub debug_server_page: bool,
    /// Flutter: saving a Dart file of a running debug session hot reloads the app.
    pub flutter_hot_reload_on_save: bool,
    /// Java: whether to reload changed classes into running debug sessions after compilation.
    pub hot_swap_after_compile: HotSwapPolicy,
    /// Built-in Server: whether it listens at all. Browser previews don't need it.
    pub built_in_server_enabled: bool,
    /// Built-in Server: starting loopback port for `/api/file/<path>:<line>` requests.
    pub built_in_server_port: u16,
    pub allow_external_links: bool,
    pub python: PythonDebuggerSettings,
    pub cpp: CppDebuggerSettings,
}

impl Default for DebuggerSettings {
    fn default() -> Self {
        Self {
            show_on_breakpoint: true,
            focus_app_on_breakpoint: false,
            hide_on_termination: false,
            unmute_on_finish: false,
            variables_on_breakpoint: true,
            breakpoints_any_file: false,
            run_to_cursor_inlay: true,
            inline_values: true,
            sort_values: false,
            hide_null_elements: false,
            live_watches: false,
            value_tooltip: true,
            value_tooltip_on_selection: true,
            value_tooltip_delay: 700,
            skip_library_code: true,
            debug_server_page: false,
            flutter_hot_reload_on_save: true,
            hot_swap_after_compile: HotSwapPolicy::Ask,
            built_in_server_enabled: true,
            built_in_server_port: 63342,
            allow_external_links: true,
            python: PythonDebuggerSettings::default(),
            cpp: CppDebuggerSettings::default(),
        }
    }
}

/// Python Debugger (debugpy launch options).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct PythonDebuggerSettings {
    pub attach_subprocess: bool,
    pub gevent: bool,
    pub show_return_values: bool,
}

impl Default for PythonDebuggerSettings {
    fn default() -> Self {
        Self { attach_subprocess: true, gevent: false, show_return_values: false }
    }
}

/// C/C++ debugger executables. Empty paths use automatic discovery.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct CppDebuggerSettings {
    pub gdb_executable: String,
    pub lldb_dap_executable: String,
}

/// Run/Debug configuration behaviour.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct RunSettings {
    /// Target for configurations without an explicit target. Empty = local.
    pub default_target: String,
    /// Whether to populate the run configuration list from project files.
    pub auto_detect_configurations: bool,
    /// Stable configuration kind ids. Saved configurations are never filtered.
    pub excluded_configuration_types: Vec<String>,
    pub confirm_rerun: bool,
    /// Ask before closing a Run tab whose process is still running.
    pub confirm_terminate: bool,
    pub show_on_start: bool,
    /// New Run/Debug tabs start pinned: a later run doesn't take their place once finished.
    pub pin_tabs: bool,
    /// Grace period between interrupt and kill when stopping a process.
    pub termination_timeout_ms: u32,
}

impl RunSettings {
    pub fn detects(&self, kind: &str) -> bool {
        self.auto_detect_configurations && !self.excluded_configuration_types.iter().any(|excluded| excluded == kind)
    }
}

impl Default for RunSettings {
    fn default() -> Self {
        Self {
            default_target: String::new(),
            auto_detect_configurations: true,
            excluded_configuration_types: Vec::new(),
            confirm_rerun: true,
            confirm_terminate: true,
            show_on_start: true,
            pin_tabs: false,
            termination_timeout_ms: 3000,
        }
    }
}

/// Tools › Terminal.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct TerminalSettings {
    /// Empty = project root; relative paths resolve against it.
    pub start_directory: String,
    pub env: BTreeMap<String, String>,
    /// Shell command line; empty = the login shell.
    pub shell_path: String,
    /// Name of new tabs; empty = "Local", or the host's name in a remote window.
    pub tab_name: String,
    /// Title a program sets (OSC 0/2) as the tab's name: `running` (while a command runs),
    /// `always`, or `off`.
    pub app_title_as_tab_name: String,
    pub keep_ssh_tab_name: bool,
    pub audible_bell: bool,
    /// Bell volume in percent. 50 preserves the original sound level.
    pub bell_volume: u8,
    pub close_on_exit: bool,
    pub mouse_reporting: bool,
    pub copy_on_selection: bool,
    /// Programs may set the clipboard with OSC 52 (tmux, Neovim, TUIs over SSH); never read it.
    pub osc52_clipboard: bool,
    pub paste_on_middle_click: bool,
    /// Right-click pastes instead of opening the context menu (Ctrl or Shift + right-click still opens it).
    pub right_click_paste: bool,
    pub override_ide_shortcuts: bool,
    pub shell_integration: bool,
    pub use_project_sdks: bool,
    pub highlight_hyperlinks: bool,
    /// Highlights typed commands the IDE recognises; Run Highlighted Command runs them with it.
    pub run_commands_using_ide: bool,
    /// When the completion popup opens by itself at a prompt: `parameters` | `always` | `never`.
    pub completion_popup: String,
    pub option_as_meta: bool,
    /// Escape moves focus to the editor instead of reaching the shell.
    pub escape_to_editor: bool,
    /// `block` | `underline` | `bar`.
    pub cursor_shape: String,
    pub cursor_blink: bool,
    /// Cap PTY→xterm paint rate: `unlimited` | `60` | `30` | `15` | `10`.
    pub max_fps: String,
    pub use_editor_font: bool,
    pub font_family: String,
    pub font_size: f32,
    /// Multiple of the cell height.
    pub line_height: f32,
    /// Font tried for glyphs the main font lacks; empty = none.
    pub fallback_font_family: String,
    /// Multiple of the cell width.
    pub column_width: f32,
}

impl Default for TerminalSettings {
    fn default() -> Self {
        Self {
            start_directory: String::new(),
            env: BTreeMap::new(),
            shell_path: String::new(),
            tab_name: String::new(),
            app_title_as_tab_name: "running".into(),
            keep_ssh_tab_name: false,
            audible_bell: true,
            bell_volume: 50,
            close_on_exit: true,
            mouse_reporting: true,
            copy_on_selection: false,
            osc52_clipboard: true,
            paste_on_middle_click: true,
            right_click_paste: false,
            override_ide_shortcuts: true,
            shell_integration: true,
            use_project_sdks: false,
            highlight_hyperlinks: true,
            run_commands_using_ide: true,
            completion_popup: "parameters".into(),
            option_as_meta: false,
            escape_to_editor: false,
            cursor_shape: "block".into(),
            cursor_blink: true,
            max_fps: "unlimited".into(),
            use_editor_font: true,
            font_family: "JetBrains Mono".into(),
            font_size: 13.0,
            line_height: 1.0,
            fallback_font_family: String::new(),
            column_width: 1.0,
        }
    }
}

/// Tools › Actions on Save (Reformat code is `editor.formatOnSave`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ActionsOnSaveSettings {
    pub optimize_imports: bool,
    /// Rearrange code: class members in arrangement order, for the languages that have it.
    pub rearrange: bool,
    /// Run code cleanup (`source.fixAll`).
    pub cleanup: bool,
}

/// Tools › External Tools entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct ExternalTool {
    pub id: String,
    pub name: String,
    pub description: String,
    pub group: String,
    pub enabled: bool,
    pub program: String,
    /// Arguments with macros (`$FilePath$`, `$ProjectFileDir$`…), shell-quoted.
    pub arguments: String,
    pub working_directory: String,
    pub synchronize_after: bool,
    pub open_console: bool,
    /// Regular expressions with `$FILE_PATH$`, `$LINE$` and `$COLUMN$`: matching output links to the file.
    pub output_filters: Vec<String>,
}

impl Default for ExternalTool {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            description: String::new(),
            group: "External Tools".into(),
            enabled: true,
            program: String::new(),
            arguments: String::new(),
            working_directory: "$ProjectFileDir$".into(),
            synchronize_after: true,
            open_console: true,
            output_filters: Vec::new(),
        }
    }
}

/// Tools › Agents: Command Execution Policy (whitelist and blacklist patterns).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentSecuritySettings {
    /// Commands or patterns (`git status*`, `pwd`) automatically approved without prompting.
    pub allowed_commands: Vec<String>,
    /// Commands or patterns (`rm -rf *`, `mkfs*`) automatically rejected.
    pub blocked_commands: Vec<String>,
}

impl Default for AgentSecuritySettings {
    fn default() -> Self {
        Self {
            allowed_commands: Vec::new(),
            blocked_commands: vec![
                "rm -rf *".into(),
                "rm -rf /".into(),
                "mkfs*".into(),
                "dd *".into(),
                ":(){ :|:& };:".into(),
                "shutdown*".into(),
                "reboot*".into(),
            ],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_show_return_values_defaults_off_and_round_trips() {
        let old: PythonDebuggerSettings = serde_json::from_str(r#"{"attachSubprocess":false}"#).unwrap();
        assert!(!old.attach_subprocess);
        assert!(!old.gevent);
        assert!(!old.show_return_values);
        assert_eq!(serde_json::to_value(&old).unwrap()["showReturnValues"], false);
        let on: PythonDebuggerSettings = serde_json::from_str(r#"{"showReturnValues":true}"#).unwrap();
        assert!(on.show_return_values);
        assert!(on.attach_subprocess);
        assert_eq!(serde_json::to_value(&on).unwrap()["showReturnValues"], true);
    }

    #[test]
    fn javac_heap_is_opt_in_and_can_be_cleared() {
        let old: BuildSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(old.javac_heap_mb, None);
        assert_eq!(serde_json::to_value(old).unwrap()["javacHeapMb"], serde_json::Value::Null);
        let saved: BuildSettings = serde_json::from_str(r#"{"javacHeapMb":4096}"#).unwrap();
        assert_eq!(saved.javac_heap_mb, Some(4096));
        let cleared: BuildSettings = serde_json::from_str(r#"{"javacHeapMb":null}"#).unwrap();
        assert_eq!(cleared.javac_heap_mb, None);
        assert!(serde_json::from_str::<BuildSettings>(r#"{"javacHeapMb":-1}"#).is_err());
    }

    #[test]
    fn build_window_defaults_to_errors_and_keeps_saved_preferences() {
        let old: BuildSettings = serde_json::from_str(r#"{"xcodeIndexBuild":false}"#).unwrap();
        assert_eq!(old.open_tool_window, "onError");
        assert_eq!(old.focus_tool_window, "never");
        assert!(!old.xcode_index_build);
        for when in ["always", "never", "onError"] {
            let saved: BuildSettings = serde_json::from_value(serde_json::json!({"openToolWindow": when})).unwrap();
            assert_eq!(saved.open_tool_window, when);
        }
    }

    #[test]
    fn project_sdks_are_opt_in_for_existing_terminals() {
        let old: TerminalSettings = serde_json::from_str(r#"{"shellIntegration":true}"#).unwrap();
        assert!(!old.use_project_sdks);
        let on: TerminalSettings = serde_json::from_str(r#"{"useProjectSdks":true}"#).unwrap();
        assert_eq!(serde_json::to_value(on).unwrap()["useProjectSdks"], true);
    }

    #[test]
    fn terminal_bell_volume_defaults_for_old_settings_and_round_trips() {
        let old: TerminalSettings = serde_json::from_str(r#"{"audibleBell":false}"#).unwrap();
        assert!(!old.audible_bell);
        assert_eq!(old.bell_volume, 50);
        let muted: TerminalSettings = serde_json::from_str(r#"{"bellVolume":0}"#).unwrap();
        assert_eq!(serde_json::to_value(muted).unwrap()["bellVolume"], 0);
    }

    #[test]
    fn a_typed_local_tab_name_differs_from_the_default() {
        let missing: TerminalSettings = serde_json::from_str("{}").unwrap();
        let typed: TerminalSettings = serde_json::from_str(r#"{"tabName":"Local"}"#).unwrap();
        assert_eq!(serde_json::to_value(&missing).unwrap()["tabName"], "");
        assert_eq!(serde_json::to_value(&typed).unwrap()["tabName"], "Local");
    }

    #[test]
    fn keep_ssh_tab_name_defaults_off_and_round_trips() {
        let old: TerminalSettings = serde_json::from_str(r#"{"appTitleAsTabName":"always"}"#).unwrap();
        let on: TerminalSettings = serde_json::from_str(r#"{"keepSshTabName":true}"#).unwrap();
        assert_eq!(serde_json::to_value(&on).unwrap()["keepSshTabName"], true);
        assert_eq!(serde_json::to_value(&old).unwrap()["keepSshTabName"], false);
    }

    #[test]
    fn ruff_safe_fixes_on_commit_default_off_and_round_trip() {
        let old: CommitSettings = serde_json::from_str(r#"{"reformat":true}"#).unwrap();
        assert!(old.reformat);
        assert!(!old.fix_on_commit);
        let on: CommitSettings = serde_json::from_str(r#"{"fixOnCommit":true}"#).unwrap();
        assert!(on.fix_on_commit);
        assert_eq!(serde_json::to_value(&on).unwrap()["fixOnCommit"], true);
    }

    #[test]
    fn git_defaults_enabled_and_can_be_disabled() {
        let missing: GitSettings = serde_json::from_str("{}").unwrap();
        let off: GitSettings = serde_json::from_str(r#"{"enabled":false}"#).unwrap();
        assert!(missing.enabled);
        assert!(!off.enabled);
    }

    #[test]
    fn clone_submodules_defaults_on_and_can_be_disabled() {
        let missing: GitSettings = serde_json::from_str("{}").unwrap();
        let off: GitSettings = serde_json::from_str(r#"{"cloneSubmodules":false}"#).unwrap();
        assert!(missing.clone_submodules);
        assert!(!off.clone_submodules);
    }

    #[test]
    fn project_view_branches_default_on_and_keep_an_explicit_opt_out() {
        let missing: GitSettings = serde_json::from_str("{}").unwrap();
        let off: GitSettings = serde_json::from_str(r#"{"showBranchInProjectView":false}"#).unwrap();
        assert!(missing.show_branch_in_project_view);
        assert!(!off.show_branch_in_project_view);
    }

    #[test]
    fn project_view_sync_details_default_off_and_can_be_enabled() {
        let missing: GitSettings = serde_json::from_str("{}").unwrap();
        let on: GitSettings = serde_json::from_str(r#"{"showSyncDetailsInProjectView":true}"#).unwrap();
        assert!(!missing.show_sync_details_in_project_view);
        assert!(on.show_sync_details_in_project_view);
    }

    #[test]
    fn project_view_counts_untracked_files_and_can_leave_them_out() {
        let missing: GitSettings = serde_json::from_str("{}").unwrap();
        let off: GitSettings = serde_json::from_str(r#"{"includeUntrackedInProjectView":false}"#).unwrap();
        assert!(missing.include_untracked_in_project_view);
        assert!(!off.include_untracked_in_project_view);
    }

    #[test]
    fn git_settings_without_sync_key_execute_on_all_repositories() {
        let missing: GitSettings = serde_json::from_str("{}").unwrap();
        assert!(missing.sync_branch_operations);
        let off: GitSettings = serde_json::from_str(r#"{"syncBranchOperations":false}"#).unwrap();
        assert!(!off.sync_branch_operations);
    }

    #[test]
    fn debugger_hotswap_after_compile_defaults_to_ask_and_roundtrips() {
        let missing: DebuggerSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(missing.hot_swap_after_compile, HotSwapPolicy::Ask);
        for (raw, expected) in
            [("ask", HotSwapPolicy::Ask), ("always", HotSwapPolicy::Always), ("never", HotSwapPolicy::Never)]
        {
            let parsed: DebuggerSettings =
                serde_json::from_str(&format!(r#"{{"hotSwapAfterCompile":"{raw}"}}"#)).unwrap();
            assert_eq!(parsed.hot_swap_after_compile, expected);
            let serialized = serde_json::to_value(&parsed).unwrap();
            assert_eq!(serialized["hotSwapAfterCompile"], raw);
        }
    }

    #[test]
    fn cpp_debugger_paths_default_to_empty_and_roundtrip() {
        let missing: DebuggerSettings = serde_json::from_str("{}").unwrap();
        assert!(missing.cpp.gdb_executable.is_empty());
        assert!(missing.cpp.lldb_dap_executable.is_empty());

        let cpp = serde_json::json!({"gdbExecutable": "tools/gdb-16", "lldbDapExecutable": "/opt/llvm/bin/lldb-dap"});
        let settings: DebuggerSettings = serde_json::from_value(serde_json::json!({"cpp": cpp})).unwrap();
        assert_eq!(settings.cpp.gdb_executable, "tools/gdb-16");
        assert_eq!(settings.cpp.lldb_dap_executable, "/opt/llvm/bin/lldb-dap");
        assert_eq!(serde_json::to_value(&settings).unwrap()["cpp"], cpp);
    }
}
