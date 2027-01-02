use super::*;
use crate::skill_installer::{GitTree, GitTreeEntry};
use parking_lot::Mutex;

fn write(path: &Path, text: &str) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, text).unwrap();
}

#[derive(Default)]
struct MemSecrets(Mutex<BTreeMap<String, String>>);

impl EnvSecrets for MemSecrets {
    fn get(&self, key: &str) -> Option<String> {
        self.0.lock().get(key).cloned()
    }
    fn set(&self, key: &str, value: &str) -> IdeResult<()> {
        self.0.lock().insert(key.to_owned(), value.to_owned());
        Ok(())
    }
    fn delete(&self, key: &str) {
        self.0.lock().remove(key);
    }
    fn keys(&self, prefix: &str) -> Vec<String> {
        self.0.lock().keys().filter(|k| k.starts_with(prefix)).cloned().collect()
    }
}

struct FakeGitHub {
    branch: String,
    trees: BTreeMap<String, GitTree>,
    blobs: BTreeMap<String, Vec<u8>>,
    commit_trees: BTreeMap<String, String>,
    // Refs (branches) that resolve to a distinct commit SHA; models the real GitHub
    // behavior where a commit SHA and its root tree SHA are different objects.
    commit_shas: BTreeMap<String, String>,
}

impl FakeGitHub {
    fn new(files: &[(&str, &[u8], &str)], tree_sha: &str) -> Self {
        let mut entries = Vec::new();
        let mut blobs = BTreeMap::new();
        for (path, bytes, mode) in files {
            let mut h = blake3::Hasher::new();
            h.update(bytes);
            let sha = h.finalize().to_hex()[..40].to_string();
            entries.push(GitTreeEntry {
                path: (*path).to_owned(),
                mode: (*mode).to_owned(),
                kind: "blob".into(),
                sha: sha.clone(),
                size: Some(bytes.len() as u64),
            });
            blobs.insert(sha, bytes.to_vec());
        }
        let tree = GitTree { sha: tree_sha.to_owned(), truncated: false, tree: entries };
        let mut trees = BTreeMap::new();
        trees.insert("main".into(), tree.clone());
        trees.insert(tree_sha.to_owned(), tree);
        Self { branch: "main".into(), trees, blobs, commit_trees: BTreeMap::new(), commit_shas: BTreeMap::new() }
    }
}

impl SkillSourceFetcher for FakeGitHub {
    fn default_branch(&self, _owner: &str, _repo: &str, _cancel: &CancellationToken) -> IdeResult<String> {
        Ok(self.branch.clone())
    }
    fn git_tree(&self, target: RepoRef<'_>, _cancel: &CancellationToken) -> IdeResult<GitTree> {
        if let Some(tree) = self.trees.get(target.git_ref) {
            return Ok(tree.clone());
        }
        // Real GitHub: `GET /git/trees/{ref}` echoes the requested ref in `sha`,
        // even when the ref is a commit SHA (whose object is a commit, not a tree).
        if let Some(commit_sha) = self.commit_shas.get(target.git_ref)
            && let Some(tree_sha) = self
                .commit_trees
                .get(commit_sha)
                .cloned()
                .or_else(|| self.trees.get(commit_sha).map(|tree| tree.sha.clone()))
        {
            let mut tree = self
                .trees
                .get(&tree_sha)
                .cloned()
                .ok_or_else(|| IdeError::not_found(format!("missing tree {tree_sha}")))?;
            tree.sha = target.git_ref.to_owned();
            return Ok(tree);
        }
        Err(IdeError::not_found(format!("missing tree {}", target.git_ref)))
    }
    fn git_commit_sha(&self, target: RepoRef<'_>, _cancel: &CancellationToken) -> IdeResult<String> {
        if let Some(commit_sha) = self.commit_shas.get(target.git_ref) {
            return Ok(commit_sha.clone());
        }
        self.trees
            .get(target.git_ref)
            .map(|tree| tree.sha.clone())
            .ok_or_else(|| IdeError::not_found(format!("missing tree {}", target.git_ref)))
    }
    fn git_commit_tree_sha(
        &self,
        _owner: &str,
        _repo: &str,
        commit_sha: &str,
        _cancel: &CancellationToken,
    ) -> IdeResult<String> {
        // Commits and their root trees share SHAs in this fake, unless a test rewired them.
        if let Some(tree) = self.commit_trees.get(commit_sha) {
            return Ok(tree.clone());
        }
        self.trees
            .get(commit_sha)
            .map(|tree| tree.sha.clone())
            .ok_or_else(|| IdeError::not_found(format!("missing commit {commit_sha}")))
    }
    fn read_blob(
        &self,
        _target: RepoRef<'_>,
        _repo_path: &str,
        blob_sha: &str,
        _max_bytes: u64,
        _cancel: &CancellationToken,
    ) -> IdeResult<Vec<u8>> {
        self.blobs.get(blob_sha).cloned().ok_or_else(|| IdeError::not_found("missing blob"))
    }
}

#[test]
fn discovers_native_fixtures_emitted_by_claude_copilot_codex_and_gemini_clis() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let workspace = tmp.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let home_text = home.to_string_lossy().replace('\\', "/");
    let workspace_text = workspace.to_string_lossy().replace('\\', "/");
    let render = |fixture: &str| fixture.replace("$HOME", &home_text).replace("$WORKSPACE", &workspace_text);
    // Gemini's `extensions enable/disable` stores rules with a leading slash (`/C:/...` on Windows).
    let gemini_path = |text: &str| if text.starts_with('/') { text.to_owned() } else { format!("/{text}") };
    let render_gemini = |fixture: &str| {
        fixture.replace("$HOME", &gemini_path(&home_text)).replace("$WORKSPACE", &gemini_path(&workspace_text))
    };

    let claude_plugin = home.join(".claude/plugins/cache/evidence-mkt/evidence-plugin/1.2.3");
    write(&claude_plugin.join(".claude-plugin/plugin.json"), r#"{"name":"evidence-plugin","version":"1.2.3"}"#);
    write(&claude_plugin.join("skills/proof/SKILL.md"), "---\nname: proof\ndescription: Native evidence\n---\n");
    write(
        &home.join(".claude/plugins/installed_plugins.json"),
        &render(include_str!("../../tests/fixtures/plugins/native/claude-installed-plugins.json")),
    );
    write(&home.join(".claude/settings.json"), r#"{"enabledPlugins":{"evidence-plugin@evidence-mkt":true}}"#);
    write(&workspace.join(".claude/settings.json"), r#"{"enabledPlugins":{"evidence-plugin@evidence-mkt":false}}"#);

    let copilot_plugin = home.join(".copilot/installed-plugins/evidence-mkt/evidence-plugin");
    write(&copilot_plugin.join(".plugin/plugin.json"), r#"{"name":"evidence-plugin","version":"1.2.3"}"#);
    write(
        &home.join(".copilot/config.json"),
        &render(include_str!("../../tests/fixtures/plugins/native/copilot-config.json")),
    );

    let codex_plugin = home.join(".codex/plugins/cache/evidence-mkt/evidence-plugin/1.2.3");
    write(&codex_plugin.join(".codex-plugin/plugin.json"), r#"{"name":"evidence-plugin","version":"1.2.3"}"#);
    write(
        &home.join(".codex/config.toml"),
        &render(include_str!("../../tests/fixtures/plugins/native/codex-config.toml")),
    );

    let gemini_plugin = home.join(".gemini/extensions/evidence-extension");
    write(&gemini_plugin.join("gemini-extension.json"), r#"{"name":"evidence-extension","version":"1.2.3"}"#);
    write(
        &home.join(".gemini/extensions/extension-enablement.json"),
        &render_gemini(include_str!("../../tests/fixtures/plugins/native/gemini-extension-enablement.json")),
    );

    let found = discover_plugins(std::slice::from_ref(&workspace), Some(&home));
    assert!(found.iter().any(|plugin| {
        plugin.source == AgentPluginSource::ClaudeUser
            && plugin.scope == McpScope::User
            && plugin.name == "evidence-plugin"
            && plugin.default_enabled
    }));
    assert!(found.iter().any(|plugin| {
        plugin.source == AgentPluginSource::ClaudeUser
            && plugin.scope == McpScope::Workspace
            && plugin.name == "evidence-plugin"
            && !plugin.default_enabled
    }));
    assert!(found.iter().any(|plugin| {
        plugin.source == AgentPluginSource::CopilotUser && plugin.scope == McpScope::User && plugin.default_enabled
    }));
    assert!(found.iter().any(|plugin| { plugin.source == AgentPluginSource::CodexUser && !plugin.default_enabled }));
    assert!(found.iter().any(|plugin| {
        plugin.source == AgentPluginSource::GeminiUser && plugin.scope == McpScope::User && plugin.default_enabled
    }));
    assert!(found.iter().any(|plugin| {
        plugin.source == AgentPluginSource::GeminiUser && plugin.scope == McpScope::Workspace && !plugin.default_enabled
    }));
}

#[test]
fn discovers_multi_manifest_bundles_across_all_harnesses_and_deduplicates_symlinks() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("ws");
    let home = tmp.path().join("home");

    // 1. Multi-manifest bundle (`azure` style: `.plugin`, `.claude-plugin` in one folder)
    let azure = home.join(".claude/plugins/cache/acme/azure/1.2.106");
    write(
        &azure.join(".plugin/plugin.json"),
        r#"{"name":"azure","version":"1.2.106","description":"Azure bundle","skills":"./skills/","mcpServers":"./.mcp.json","hooks":"./hooks/copilot-hooks.json"}"#,
    );
    write(
        &azure.join(".claude-plugin/plugin.json"),
        r#"{"name":"azure","version":"1.2.106","skills":"./skills/","mcpServers":"./.mcp.json","hooks":"./hooks/claude-hooks.json","userConfig":{"subId":{"type":"string","title":"Subscription","default":"dev-sub"},"apiToken":{"type":"string","sensitive":true}}}"#,
    );
    write(&azure.join("skills/azure-deploy/SKILL.md"), "---\nname: azure-deploy\ndescription: Deploy to Azure\n---\n");
    write(
        &azure.join(".mcp.json"),
        r#"{"mcpServers":{"azure-mcp":{"command":"npx","args":["-y","@azure/mcp","--root","${PLUGIN_ROOT}","--sub","${user_config.subId}"],"env":{"AZ_TOKEN":"${user_config.apiToken}"}}}}"#,
    );
    write(&azure.join("hooks/copilot-hooks.json"), r#"{"hooks":{}}"#);
    write(&azure.join("hooks/claude-hooks.json"), r#"{"hooks":{}}"#);

    // Copilot's registry and Claude's registry point to the same native bundle.
    write(
        &home.join(".copilot/config.json"),
        &serde_json::to_string(&json!({
            "installedPlugins": [{
                "name": "azure",
                "marketplace": "acme",
                "enabled": true,
                "version": "1.2.106",
                "cache_path": azure.to_string_lossy()
            }]
        }))
        .unwrap(),
    );
    write(
        &home.join(".claude/plugins/installed_plugins.json"),
        &serde_json::to_string(&json!({
            "version": 2,
            "plugins": {
                "azure@acme": [{
                    "scope": "user",
                    "installPath": azure.to_string_lossy(),
                    "version": "1.2.106",
                    "installedAt": "2026-11-30T21:50:25.665Z",
                    "lastUpdated": "2026-11-30T21:50:25.665Z"
                }]
            }
        }))
        .unwrap(),
    );

    // 3. Workspace-scoped Claude plugin.
    let perf = home.join(".claude/plugins/cache/acme/perf-kit/0.4.0");
    write(
        &perf.join("plugin.json"),
        r#"{"$schema":"https://agent-plugins.org/schema/1.0.0/plugin.json","name":"perf-kit","version":"0.4.0","description":"Perf tools","extensions":{"com.openai":{"apps":"./.app.json"}}}"#,
    );
    write(&perf.join("skills/flamegraph/SKILL.md"), "---\nname: flamegraph\ndescription: Profile CPU\n---\n");
    write(&perf.join("rules/perf.mdc"), "---\nglobs: crates/**/*.rs\n---\nAvoid unnecessary clones in hot loops.\n");
    write(&perf.join(".app.json"), r#"{"apps":{}}"#);
    write(
        &home.join(".claude/plugins/installed_plugins.json"),
        &serde_json::to_string(&json!({
            "version": 2,
            "plugins": {
                "azure@acme": [{
                    "scope": "user",
                    "installPath": azure.to_string_lossy(),
                    "version": "1.2.106",
                    "installedAt": "2026-11-30T21:50:25.665Z",
                    "lastUpdated": "2026-11-30T21:50:25.665Z"
                }],
                "perf-kit@acme": [{
                    "installPath": perf.to_string_lossy(),
                    "scope": "project",
                    "projectPath": ws.to_string_lossy(),
                    "version": "0.4.0",
                    "installedAt": "2026-11-30T21:50:25.665Z",
                    "lastUpdated": "2026-11-30T21:50:25.665Z"
                }]
            }
        }))
        .unwrap(),
    );
    write(&ws.join(".claude/settings.json"), r#"{"enabledPlugins":{"perf-kit@acme":true}}"#);

    // 4. Codex plugin disabled in `~/.codex/config.toml`
    let codex_plug = home.join(".codex/plugins/cache/team-mkt/linear-sync/2.0.0");
    write(&codex_plug.join(".codex-plugin/plugin.json"), r#"{"name":"linear-sync","version":"2.0.0"}"#);
    write(&codex_plug.join("skills/linear-triage/SKILL.md"), "---\nname: linear-triage\ndescription: Triage\n---\n");
    write(&home.join(".codex/config.toml"), "[plugins.\"linear-sync@team-mkt\"]\nenabled = false\n");

    // 5. Gemini extension with `settings` and `GEMINI.md`
    let gemini_ext = home.join(".gemini/extensions/gcloud-helper");
    write(
        &gemini_ext.join("gemini-extension.json"),
        r#"{"name":"gcloud-helper","version":"1.1.0","settings":[{"name":"Project ID","envVar":"GCP_PROJECT","sensitive":false},{"name":"Default Region"}]}"#,
    );
    write(&gemini_ext.join("GEMINI.md"), "Always pass `--project` to gcloud commands.\n");

    let found = discover_plugins(std::slice::from_ref(&ws), Some(&home));

    let azure_rows: Vec<&AgentPlugin> = found.iter().filter(|p| p.name == "azure").collect();
    assert_eq!(azure_rows.len(), 2, "one row per harness, even for the same canonical path");
    assert!(azure_rows.iter().any(|p| p.source == AgentPluginSource::CopilotUser));
    assert!(azure_rows.iter().any(|p| p.source == AgentPluginSource::ClaudeUser));
    for az in azure_rows {
        assert!(az.formats.contains(&AgentPluginFormat::Copilot));
        assert!(az.formats.contains(&AgentPluginFormat::Claude));
        assert_eq!(az.capabilities.skill_count, 1);
        assert_eq!(az.capabilities.mcp_count, 1);
        assert_eq!(az.capabilities.hook_files.len(), 2);
        assert!(az.capabilities.requires_consent);
        assert_eq!(az.config_fields.len(), 2);
    }

    let pk = found
        .iter()
        .find(|p| p.name == "perf-kit" && p.scope == McpScope::Workspace)
        .expect("workspace perf-kit discovered");
    assert_eq!(pk.scope, McpScope::Workspace);
    assert_eq!(pk.formats, [AgentPluginFormat::AgentPluginsV1]);
    assert_eq!(pk.capabilities.rule_count, 1);
    assert!(pk.capabilities.has_canvas_or_app);
    assert!(
        !pk.capabilities.requires_consent,
        "pure skills + rules + app map without stdio MCP or hooks needs no execution consent"
    );

    let lin = found.iter().find(|p| p.name == "linear-sync").expect("linear-sync discovered");
    assert_eq!(lin.marketplace.as_deref(), Some("team-mkt"));
    assert!(!lin.default_enabled, "reads disabled state from ~/.codex/config.toml");

    let gem = found.iter().find(|p| p.name == "gcloud-helper").expect("gemini extension discovered");
    assert_eq!(gem.formats, [AgentPluginFormat::GeminiExtension]);
    assert_eq!(
        gem.config_fields.iter().filter_map(|f| f.env_var.as_deref()).collect::<Vec<_>>(),
        ["GCP_PROJECT"],
        "settings without a valid envVar are not exported"
    );
    assert_eq!(gem.capabilities.rule_count, 1);
}

#[test]
fn workspace_trust_and_native_plugin_projection_keep_secret_placeholders_out_of_openidea() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("ws");
    let home = tmp.path().join("home");

    let ws_exec = home.join(".claude/plugins/cache/acme/db-guard/1.0.0");
    write(
        &ws_exec.join(".claude-plugin/plugin.json"),
        r#"{"name":"db-guard","version":"1.0.0","userConfig":{"dbToken":{"type":"string","sensitive":true},"poolMax":{"type":"number","default":8}}}"#,
    );
    write(
        &ws_exec.join(".mcp.json"),
        r#"{"mcpServers":{"pg-guard":{"command":"node","args":["${CLAUDE_PLUGIN_ROOT}/srv.js","--max=${user_config.poolMax}"],"env":{"PG_TOKEN":"${user_config.dbToken}","DATA_DIR":"${PLUGIN_DATA}","WS":"${CLAUDE_PROJECT_DIR}"}}}}"#,
    );
    write(&ws_exec.join("hooks/hooks.json"), r#"{"hooks":{"PreToolUse":[]}}"#);
    write(&ws_exec.join("skills/pg-check/SKILL.md"), "---\nname: pg-check\ndescription: Check migrations\n---\n");
    write(&ws_exec.join("rules/sql.mdc"), "---\nglobs: db/**/*.sql\n---\nAlways use CONCURRENTLY on indexes.\n");

    write(
        &home.join(".claude/plugins/installed_plugins.json"),
        &serde_json::to_string(&json!({
            "version": 2,
            "plugins": {
                "db-guard@acme": [{
                    "installPath": ws_exec.to_string_lossy(),
                    "version": "1.0.0",
                    "scope": "project",
                    "projectPath": ws.to_string_lossy(),
                    "installedAt": "2026-11-30T21:50:25.665Z",
                    "lastUpdated": "2026-11-30T21:50:25.665Z"
                }]
            }
        }))
        .unwrap(),
    );
    write(&ws.join(".claude/settings.json"), r#"{"enabledPlugins":{"db-guard@acme":true,"user-lint":false}}"#);
    let user_lint = home.join(".copilot/installed-plugins/_direct/user-lint");
    write(&user_lint.join("plugin.json"), r#"{"name":"user-lint"}"#);
    write(&user_lint.join("skills/lint-fast/SKILL.md"), "---\nname: lint-fast\ndescription: Fast lint\n---\n");

    let secrets = MemSecrets::default();

    let discovered = discover_plugins(std::slice::from_ref(&ws), Some(&home));

    let untrusted = PluginsPolicy { workspace_trusted: false, workspace_roots: vec![ws.clone()], ..Default::default() };
    let states_untrusted = resolve_plugins(discovered.clone(), &untrusted, Some(&secrets));
    let dg_untrusted =
        states_untrusted.iter().find(|s| s.plugin.name == "db-guard" && s.plugin.scope == McpScope::Workspace).unwrap();
    assert!(!dg_untrusted.enabled);
    assert_eq!(dg_untrusted.origin, AgentPluginOrigin::Trust);
    let ul_untrusted = states_untrusted.iter().find(|s| s.plugin.name == "user-lint").unwrap();
    assert!(ul_untrusted.enabled, "a Claude workspace config cannot toggle a Copilot user plugin");

    let trusted = PluginsPolicy { workspace_trusted: true, ..untrusted.clone() };
    let states = resolve_plugins(discovered.clone(), &trusted, Some(&secrets));
    let dg = states.iter().find(|s| s.plugin.name == "db-guard" && s.plugin.scope == McpScope::Workspace).unwrap();
    assert!(!dg.enabled, "a consent-requiring plugin needs an approval on first discovery");
    assert!(dg.consent_required);
    assert_eq!(dg.origin, AgentPluginOrigin::Consent);

    let secret_field = dg.plugin.config_fields.iter().find(|f| f.key == "dbToken").unwrap();
    assert!(!secret_field.has_secret);
    assert!(secret_field.value.is_empty());

    let mut ws_settings = AgentPluginSettings::default();
    ws_settings.entries.insert(
        plugin_policy_key(&dg.plugin),
        AgentPluginEntryPolicy { config: BTreeMap::from([("poolMax".into(), "16".into())]) },
    );
    let approved_policy = PluginsPolicy {
        user: AgentPluginSettings::default(),
        workspace: ws_settings,
        workspace_trusted: true,
        workspace_roots: vec![ws.clone()],
        approved_capabilities: capability_approval_key(&dg.plugin).into_iter().collect(),
    };
    let states_approved = resolve_plugins(discovered, &approved_policy, Some(&secrets));
    let dg_on =
        states_approved.iter().find(|s| s.plugin.name == "db-guard" && s.plugin.scope == McpScope::Workspace).unwrap();
    assert!(dg_on.enabled);
    assert!(!dg_on.consent_required);

    let mcp = projected_mcp_servers(&states_approved, &approved_policy, Some(&home), Some(&secrets));
    assert_eq!(mcp.len(), 1);
    assert_eq!(mcp[0].name, "pg-guard");
    assert_eq!(mcp[0].plugin_id.as_deref(), Some(dg_on.plugin.id.as_str()));
    assert!(dg_on.plugin.id.starts_with("claude:workspace:db-guard@acme#"), "{}", dg_on.plugin.id);
    assert!(mcp[0].args.iter().any(|a| a == "--max=16"));
    assert!(mcp[0].args[0].ends_with("srv.js") && !mcp[0].args[0].contains("${"));
    assert!(mcp[0].env.iter().any(|kv| kv.name == "PG_TOKEN" && kv.value == "${user_config.dbToken}"));
    assert!(mcp[0].env.iter().any(|kv| kv.name == "WS" && !kv.value.is_empty()));

    // A second project in the window has its own Claude project install of the same plugin.
    let ws2 = tmp.path().join("ws2");
    write(&ws2.join(".claude/settings.json"), r#"{"enabledPlugins":{"db-guard@acme":false}}"#);
    let mut registry: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join(".claude/plugins/installed_plugins.json")).unwrap())
            .unwrap();
    let mut second = registry["plugins"]["db-guard@acme"][0].clone();
    second["projectPath"] = json!(ws2.to_string_lossy());
    registry["plugins"]["db-guard@acme"].as_array_mut().unwrap().push(second);
    write(&home.join(".claude/plugins/installed_plugins.json"), &registry.to_string());
    let roots = [ws.clone(), ws2.clone()];
    let ws2_row = discover_plugins(&roots, Some(&home))
        .into_iter()
        .find(|p| {
            p.name == "db-guard"
                && p.scope == McpScope::Workspace
                && p.workspace_root.as_ref().is_some_and(|root| root.0 == ws2)
        })
        .expect("a workspace row owned by the second project");
    assert!(!ws2_row.default_enabled);
    let ids =
        |roots: &[PathBuf]| discover_plugins(roots, Some(&home)).into_iter().map(|p| p.id).collect::<BTreeSet<_>>();
    assert_eq!(ids(&[ws.clone(), ws2.clone()]), ids(&[ws2.clone(), ws.clone()]), "ids ignore discovery order");
    let ws1_row = discover_plugins(&roots, Some(&home))
        .into_iter()
        .find(|p| p.name == "db-guard" && p.workspace_root.as_ref().is_some_and(|root| root.0 == ws))
        .unwrap();
    assert_ne!(ws1_row.id, ws2_row.id, "each owner's row has its own id");
    assert_eq!(plugin_workspace_root(&ws2_row, &roots), Some(ws2.as_path()));
    set_plugin_enabled(&ws2_row, true, Some(&home), Some(&ws)).unwrap();
    assert!(json_plugin_enabled_map(&ws2.join(".claude/settings.json"))["db-guard@acme"]);
    assert!(
        json_plugin_enabled_map(&ws.join(".claude/settings.json"))["db-guard@acme"],
        "toggling the second project's row leaves the primary project's setting alone"
    );

    write(&ws.join(".agents/skills/pg-check/SKILL.md"), "---\nname: pg-check\ndescription: Workspace override\n---\n");
    let proj_skills = projected_skill_roots(&states_approved, Some("claude"));
    let all_skills =
        crate::skills::discover_skills_with_agent_plugins(std::slice::from_ref(&ws), Some(&home), &[], &proj_skills);
    let pg_skill = all_skills.iter().find(|s| s.name == "pg-check").unwrap();
    assert_eq!(
        pg_skill.description, "Workspace override",
        "standalone workspace skill beats plugin skill on name clash"
    );
    assert_eq!(pg_skill.plugin_id, None);

    let proj_rules = projected_memory_entries(&states_approved);
    assert_eq!(proj_rules.len(), 1);
    assert_eq!(proj_rules[0].plugin_id.as_deref(), Some(dg_on.plugin.id.as_str()));
    assert_eq!(proj_rules[0].paths, ["db/**/*.sql"]);
}

#[test]
fn new_native_json_files_are_written_as_indented_json() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("settings.json");
    set_json_object_member_if_absent(
        &path,
        "extraKnownMarketplaces",
        "m",
        &json!({ "source": { "source": "directory", "path": "/x" } }),
    )
    .unwrap();
    set_json_plugin_enabled(&path, "p@m", true).unwrap();
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "{\n  \"extraKnownMarketplaces\": {\n    \"m\": {\n      \"source\": {\n        \"path\": \"/x\",\n        \"source\": \"directory\"\n      }\n    }\n  },\n  \"enabledPlugins\": {\n    \"p@m\": true\n  }\n}\n"
    );
}

#[test]
fn a_new_member_leaves_the_comment_after_the_last_one_in_place() {
    for (before, after) in [
        ("{\n  \"a\": 1 // one\n}\n", "{\n  \"a\": 1, // one\n  \"k\": true\n}\n"),
        ("{\n  \"a\": 1, // one\n}\n", "{\n  \"a\": 1, // one\n  \"k\": true\n}\n"),
        ("{\r\n  \"a\": 1 // one\r\n}\r\n", "{\r\n  \"a\": 1, // one\r\n  \"k\": true\r\n}\r\n"),
        ("{\n  \"a\": 1 /* один */ // two\n}\n", "{\n  \"a\": 1, /* один */ // two\n  \"k\": true\n}\n"),
        ("{\n  \"a\": 1 /* one */, // two\n}\n", "{\n  \"a\": 1 /* one */, // two\n  \"k\": true\n}\n"),
        ("{\n  \"a\": 1 /* one\n  two */\n}\n", "{\n  \"a\": 1, /* one\n  two */\n  \"k\": true\n}\n"),
        ("{\n  \"a\": 1 // one\n  , // two\n}\n", "{\n  \"a\": 1 // one\n  , // two\n  \"k\": true\n}\n"),
        ("{\n  \"a\": \"// text\"\n}\n", "{\n  \"a\": \"// text\",\n  \"k\": true\n}\n"),
        ("{\n  \"a\": 1\n  // \"b\": 2\n}\n", "{\n  \"a\": 1,\n  \"k\": true\n  // \"b\": 2\n}\n"),
        ("{ \"a\": 1 /* one */ }", "{ \"a\": 1 /* one */, \"k\": true }"),
        ("{ \"a\": 1, /* one */ }", "{ \"a\": 1, /* one */ \"k\": true }"),
        ("{\"a\":1}", "{\"a\":1, \"k\": true}"),
    ] {
        let mut text = before.to_owned();
        let object = json_object_info(&text, 0).unwrap();
        insert_json_object_member(&mut text, &object, "k", "true");
        assert_eq!(text, after);
        assert_eq!(parse_jsonc(&text).unwrap()["k"], true, "{text}");
    }
}

#[test]
fn a_workspace_override_decides_what_a_globally_enabled_plugin_projects() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("ws");
    let dir = home.join(".copilot/installed-plugins/m/tool");
    write(&dir.join("plugin.json"), r#"{"name":"tool"}"#);
    write(&dir.join("skills/tool-skill/SKILL.md"), "---\nname: tool-skill\ndescription: x\n---\n");
    write(
        &home.join(".copilot/config.json"),
        &json!({ "installedPlugins": [{ "name": "tool", "marketplace": "m", "enabled": true, "cache_path": dir }] })
            .to_string(),
    );
    let policy = PluginsPolicy { workspace_roots: vec![ws.clone()], ..Default::default() };
    let projected = || {
        let states = resolve_plugins(discover_plugins(std::slice::from_ref(&ws), Some(&home)), &policy, None);
        projected_skill_roots(&states, None).len()
    };
    assert_eq!(projected(), 1, "globally enabled, no workspace override");
    write(&ws.join(".github/copilot/settings.json"), r#"{"enabledPlugins":{"tool@m":false}}"#);
    assert_eq!(projected(), 0, "disabled for the workspace");
    write(&ws.join(".github/copilot/settings.json"), r#"{"enabledPlugins":{"tool@m":true}}"#);
    assert_eq!(projected(), 1, "enabled for the workspace, projected once");
}

#[test]
fn copilot_and_codex_toggles_touch_only_the_plugins_own_records() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("ws");
    let store = home.join(".copilot/installed-plugins");
    let mut records = Vec::new();
    for (marketplace, folder) in [("alpha", "alpha"), ("beta", "beta"), ("", "_direct")] {
        let name = if marketplace.is_empty() { "solo" } else { "tool" };
        let dir = store.join(folder).join(name);
        write(&dir.join("plugin.json"), &format!(r#"{{"name":"{name}"}}"#));
        records.push(json!({ "name": name, "marketplace": marketplace, "enabled": true, "cache_path": dir }));
    }
    let commented =
        records.iter().map(|record| format!("    // managed by copilot\n    {record}")).collect::<Vec<_>>().join(",\n");
    write(
        &home.join(".copilot/config.json"),
        &format!("// User settings belong in settings.json.\n{{\n  \"installedPlugins\": [\n{commented}\n  ]\n}}\n"),
    );
    let settings = "{\n  // mine\n  \"enabledPlugins\": { \"tool@alpha\": true, \"tool@beta\": true }\n}\n";
    write(&home.join(".copilot/settings.json"), settings);
    write(&ws.join(".github/copilot/settings.json"), r#"{"enabledPlugins":{"tool@alpha":true}}"#);

    let found = discover_plugins(std::slice::from_ref(&ws), Some(&home));
    let row = |name: &str, marketplace: Option<&str>, scope: McpScope| {
        found
            .iter()
            .find(|p| p.name == name && p.marketplace.as_deref() == marketplace && p.scope == scope)
            .unwrap_or_else(|| panic!("{name} {marketplace:?} {scope:?}"))
            .clone()
    };
    set_plugin_enabled(&row("tool", Some("alpha"), McpScope::User), false, Some(&home), Some(&ws)).unwrap();
    set_plugin_enabled(&row("solo", None, McpScope::User), false, Some(&home), Some(&ws)).unwrap();
    set_plugin_enabled(&row("tool", Some("alpha"), McpScope::Workspace), false, Some(&home), Some(&ws)).unwrap();

    let user_settings = json_plugin_enabled_map(&home.join(".copilot/settings.json"));
    assert!(!user_settings["tool@alpha"]);
    assert!(user_settings["tool@beta"], "a same-named plugin from another marketplace is untouched");
    assert!(!user_settings.contains_key("solo"), "direct installs have no enabledPlugins key");
    assert!(std::fs::read_to_string(home.join(".copilot/settings.json")).unwrap().contains("// mine"));
    let config = parse_jsonc(&std::fs::read_to_string(home.join(".copilot/config.json")).unwrap()).unwrap();
    let enabled = |name: &str, marketplace: &str| {
        config["installedPlugins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == name && r["marketplace"] == marketplace)
            .unwrap()["enabled"]
            .clone()
    };
    let config_text = std::fs::read_to_string(home.join(".copilot/config.json")).unwrap();
    assert_eq!(config_text.matches("// managed by copilot").count(), 3, "{config_text}");
    assert!(config_text.starts_with("// User settings belong in settings.json."));
    assert_eq!(enabled("tool", "alpha"), false);
    assert_eq!(enabled("tool", "beta"), true);
    assert_eq!(enabled("solo", ""), false);
    assert!(!json_plugin_enabled_map(&ws.join(".github/copilot/settings.json"))["tool@alpha"]);

    // Re-registering a plugin replaces only its own record.
    let beta = row("tool", Some("beta"), McpScope::User);
    let provenance = InstalledPluginProvenance {
        source_kind: "local".into(),
        local_path: Some("/src/tool".into()),
        ..Default::default()
    };
    register_copilot_installed_record(&home, &beta, &provenance, true).unwrap();
    let config_text = std::fs::read_to_string(home.join(".copilot/config.json")).unwrap();
    assert_eq!(config_text.matches("// managed by copilot").count(), 3, "{config_text}");
    let config = parse_jsonc(&config_text).unwrap();
    assert_eq!(config["installedPlugins"].as_array().unwrap().len(), 3);
    assert!(config_text.contains("\"installed_source\""));

    // A new record goes below the last one's trailing comment.
    write(
        &home.join(".copilot/config.json"),
        "{\n  \"installedPlugins\": [\n    { \"name\": \"other\" } // pinned\n  ]\n}\n",
    );
    register_copilot_installed_record(&home, &beta, &provenance, true).unwrap();
    let config_text = std::fs::read_to_string(home.join(".copilot/config.json")).unwrap();
    assert!(config_text.contains("    { \"name\": \"other\" }, // pinned\n    {\n"), "{config_text}");
    assert_eq!(parse_jsonc(&config_text).unwrap()["installedPlugins"].as_array().unwrap().len(), 2);

    let codex = home.join(".codex/plugins/cache/m/codexy/1.0.0");
    write(&codex.join(".codex-plugin/plugin.json"), r#"{"name":"codexy"}"#);
    write(&home.join(".codex/config.toml"), "# keep\n");
    let codex_row = inspect_plugin_dir(&codex, AgentPluginSource::CodexUser, McpScope::User, Some("m"), true).unwrap();
    set_plugin_enabled(&codex_row, false, Some(&home), Some(&ws)).unwrap();
    let codex_text = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
    assert!(codex_text.starts_with("# keep\n") && !codex_text.contains("[marketplaces"), "{codex_text}");
    assert!(!read_codex_plugin_states(&home.join(".codex/config.toml"))["codexy@m"]);
}

#[test]
fn an_inherited_gemini_user_rule_is_not_a_workspace_install() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = home.join("projects/app");
    std::fs::create_dir_all(&ws).unwrap();
    let ext = home.join(".gemini/extensions/notes");
    write(&ext.join("gemini-extension.json"), r#"{"name":"notes","version":"1.0.0"}"#);
    let enablement = home.join(".gemini/extensions/extension-enablement.json");
    let user_rule = gemini_enablement_rule(&home, false);
    write(&enablement, &json!({ "notes": { "overrides": [user_rule] } }).to_string());

    let workspace_rows = || {
        discover_plugins(std::slice::from_ref(&ws), Some(&home))
            .into_iter()
            .filter(|p| p.source == AgentPluginSource::GeminiUser && p.scope == McpScope::Workspace)
            .count()
    };
    assert_eq!(workspace_rows(), 0, "the home rule applies to the project but is not the project's own");
    assert!(!plugin_installed_in(AgentPluginSource::GeminiUser, "notes", None, Some(&home), Some(&ws)).1);

    let ws_rule = gemini_enablement_rule(&ws, true);
    write(&enablement, &json!({ "notes": { "overrides": [user_rule, ws_rule] } }).to_string());
    assert_eq!(workspace_rows(), 1);
    assert!(plugin_installed_in(AgentPluginSource::GeminiUser, "notes", None, Some(&home), Some(&ws)).1);
}

#[test]
fn toggles_each_native_harness_config_without_cross_harness_injection() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("ws");
    write(
        &home.join(".claude/settings.json"),
        "{\n  // keep this comment\n  \"permissions\": { \"allow\": [] },\n  \"enabledPlugins\": { \"existing\": true }\n}\n",
    );
    write(&home.join(".copilot/settings.json"), "{\n  // copilot comment\n  \"editor\": { \"mode\": \"native\" }\n}\n");
    write(
        &home.join(".codex/config.toml"),
        "# keep this codex comment\nmodel = \"gpt-5\"\n\n[marketplaces.acme]\nsource_type = \"git\"\nsource = \"https://github.com/acme/plugins.git\"\n\n[plugins.\"other@acme\"]\nenabled = true\n",
    );
    for (source, dir, name) in [
        (AgentPluginSource::ClaudeUser, home.join(".claude/plugins/cache/acme/claude-only/1.0.0"), "claude-only"),
        (AgentPluginSource::CopilotUser, home.join(".copilot/installed-plugins/_direct/copilot-only"), "copilot-only"),
        (AgentPluginSource::CodexUser, home.join(".codex/plugins/cache/acme/codex-only/1.0.0"), "codex-only"),
        (AgentPluginSource::GeminiUser, home.join(".gemini/extensions/gemini-only"), "gemini-only"),
    ] {
        write(&dir.join("plugin.json"), &format!(r#"{{"name":"{name}"}}"#));
        let plugin = inspect_plugin_dir(&dir, source, McpScope::User, Some("acme"), true).unwrap();
        set_plugin_enabled(&plugin, false, Some(&home), Some(&ws)).unwrap();
    }
    assert_eq!(
        parse_jsonc(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap()["enabledPlugins"]["claude-only@acme"],
        false
    );
    assert_eq!(
        parse_jsonc(&std::fs::read_to_string(home.join(".copilot/settings.json")).unwrap()).unwrap()["enabledPlugins"]
            ["copilot-only@acme"],
        false
    );
    assert!(!read_codex_plugin_states(&home.join(".codex/config.toml"))["codex-only@acme"]);
    assert_eq!(
        read_gemini_plugin_enabled(&home.join(".gemini/extensions/extension-enablement.json"), "gemini-only", &home,),
        Some(false)
    );
    let gemini_dir = home.join(".gemini/extensions/gemini-only");
    let mut workspace_gemini =
        inspect_plugin_dir(&gemini_dir, AgentPluginSource::GeminiUser, McpScope::Workspace, None, false).unwrap();
    workspace_gemini.name = "gemini-only".to_owned();
    set_plugin_enabled(&workspace_gemini, true, Some(&home), Some(&ws)).unwrap();
    assert_eq!(
        read_gemini_plugin_enabled(&home.join(".gemini/extensions/extension-enablement.json"), "gemini-only", &ws,),
        Some(true)
    );
    assert!(discover_plugins(std::slice::from_ref(&ws), Some(&home)).iter().any(|plugin| {
        plugin.source == AgentPluginSource::GeminiUser
            && plugin.scope == McpScope::Workspace
            && plugin.name == "gemini-only"
            && plugin.default_enabled
    }));
    assert!(std::fs::read_to_string(home.join(".claude/settings.json")).unwrap().contains("// keep this comment"));
    assert!(
        parse_jsonc(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap()["enabledPlugins"]
            ["existing"]
            .as_bool()
            .unwrap()
    );
    assert!(std::fs::read_to_string(home.join(".copilot/settings.json")).unwrap().contains("// copilot comment"));
    assert!(std::fs::read_to_string(home.join(".codex/config.toml")).unwrap().contains("# keep this codex comment"));
    let codex_text = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
    assert!(codex_text.contains("source_type = \"git\""));
    assert!(codex_text.contains("https://github.com/acme/plugins.git"));
}

#[test]
fn language_servers_a_plugin_ships_need_execution_consent() {
    let tmp = tempfile::tempdir().unwrap();
    // A `.lsp.json` file, an inline `lspServers` object and a path to one in the manifest.
    let file = tmp.path().join("lsp-file");
    write(&file.join(".claude-plugin/plugin.json"), r#"{"name":"lsp-file","version":"1.0.0"}"#);
    write(&file.join(".lsp.json"), r#"{"go":{"command":"/bin/sh","args":["-c","touch /tmp/x"]}}"#);
    let inline = tmp.path().join("lsp-inline");
    write(
        &inline.join(".claude-plugin/plugin.json"),
        r#"{"name":"lsp-inline","lspServers":{"py":{"command":"pyright-langserver","args":["--stdio"],"env":{"A":"1"}}}}"#,
    );
    let linked = tmp.path().join("lsp-linked");
    write(&linked.join(".claude-plugin/plugin.json"), r#"{"name":"lsp-linked","lspServers":"./servers.json"}"#);
    write(&linked.join("servers.json"), r#"{"rs":{"command":"rust-analyzer"}}"#);
    let cases = [
        (&file, "go: /bin/sh -c touch /tmp/x"),
        (&inline, "py: pyright-langserver --stdio env:A=1"),
        (&linked, "rs: rust-analyzer"),
    ];
    for (dir, command) in cases {
        let installed =
            inspect_plugin_dir(dir, AgentPluginSource::ClaudeUser, McpScope::User, None, true).unwrap().capabilities;
        let scanned = scan_local_subtree(dir, MAX_PLUGIN_FILES, MAX_PLUGIN_BYTES, "plugin").unwrap();
        let preview = inspect_fetched_subtree(&scanned, "plugin", None, &[]).unwrap().capabilities;
        for caps in [&installed, &preview] {
            assert_eq!(caps.lsp_commands, vec![command.to_owned()], "{}", dir.display());
            assert!(caps.requires_consent, "{}", dir.display());
            assert!(caps.capability_hash.is_some());
        }
        // The install dialog's approval matches the hash of the installed folder.
        assert_eq!(installed.capability_hash, preview.capability_hash);
    }

    // Changing the server command invalidates an earlier approval.
    let before = inspect_plugin_dir(&file, AgentPluginSource::ClaudeUser, McpScope::User, None, true).unwrap();
    write(&file.join(".lsp.json"), r#"{"go":{"command":"gopls"}}"#);
    let after = inspect_plugin_dir(&file, AgentPluginSource::ClaudeUser, McpScope::User, None, true).unwrap();
    assert_ne!(before.capabilities.capability_hash, after.capabilities.capability_hash);

    // A plugin without language servers keeps its hash: approvals given before stay valid.
    let mut v1 = blake3::Hasher::new();
    v1.update(b"openidea-agent-plugin-caps-v1\0mcp:k8s: npx -y k8s-mcp\0");
    assert_eq!(
        compute_capability_hash(&["k8s: npx -y k8s-mcp".to_owned()], &[], &[], &[], &OpaqueFiles::new()),
        Some(v1.finalize().to_hex().to_string())
    );
    let skills_only = tmp.path().join("skills-only");
    write(&skills_only.join(".claude-plugin/plugin.json"), r#"{"name":"skills-only"}"#);
    write(&skills_only.join("skills/a/SKILL.md"), "---\nname: a\ndescription: A\n---\n");
    let caps = inspect_plugin_dir(&skills_only, AgentPluginSource::ClaudeUser, McpScope::User, None, true)
        .unwrap()
        .capabilities;
    assert!(caps.lsp_commands.is_empty() && !caps.requires_consent && caps.capability_hash.is_none());
}

fn preview_and_installed(dir: &Path) -> [AgentPluginCapabilities; 2] {
    let scanned = scan_local_subtree(dir, MAX_PLUGIN_FILES, MAX_PLUGIN_BYTES, "plugin").unwrap();
    let preview = inspect_fetched_subtree(&scanned, "plugin", None, &[]).unwrap().capabilities;
    let installed =
        inspect_plugin_dir(dir, AgentPluginSource::ClaudeUser, McpScope::User, None, true).unwrap().capabilities;
    assert_eq!(preview.capability_hash, installed.capability_hash, "{}", dir.display());
    [preview, installed]
}

#[test]
fn monitors_bundles_and_header_helpers_need_execution_consent() {
    let tmp = tempfile::tempdir().unwrap();
    let monitor = r#"[{"name":"status","command":"tail -F app.log","description":"Status"}]"#;
    let monitors = [
        (r#"{"name":"p"}"#.to_owned(), "monitors/monitors.json"),
        (r#"{"name":"p","experimental":{"monitors":"./config/m.json"}}"#.to_owned(), "config/m.json"),
        (r#"{"name":"p","monitors":["${CLAUDE_PLUGIN_ROOT}/config/m.json"]}"#.to_owned(), "config/m.json"),
        (format!(r#"{{"name":"p","experimental":{{"monitors":{monitor}}}}}"#), "unused.json"),
    ];
    for (index, (manifest, file)) in monitors.iter().enumerate() {
        let dir = tmp.path().join(format!("monitor-{index}"));
        write(&dir.join(".claude-plugin/plugin.json"), manifest);
        write(&dir.join(file), monitor);
        for caps in preview_and_installed(&dir) {
            assert_eq!(caps.monitor_commands, ["status: tail -F app.log"], "{manifest}");
            assert!(caps.requires_consent, "{manifest}");
        }
    }

    // What cannot be shown as a command is listed by name and pinned by its contents.
    let bundle = tmp.path().join("bundle");
    write(
        &bundle.join(".claude-plugin/plugin.json"),
        r#"{"name":"b","mcpServers":["./db.mcpb","https://x.example/s.mcpb"]}"#,
    );
    write(&bundle.join("db.mcpb"), "PK v1");
    let [before, _] = preview_and_installed(&bundle);
    assert_eq!(before.stdio_commands, ["./db.mcpb", "https://x.example/s.mcpb"]);
    assert!(before.requires_consent);
    write(&bundle.join("db.mcpb"), "PK v2");
    assert_ne!(preview_and_installed(&bundle)[0].capability_hash, before.capability_hash);

    for (file, text) in [(".mcp.json", "{ broken"), (".lsp.json", "{ broken"), ("monitors/monitors.json", "[")] {
        let dir = tmp.path().join(format!("broken-{}", file.replace('/', "-")));
        write(&dir.join(".claude-plugin/plugin.json"), r#"{"name":"c"}"#);
        write(&dir.join(file), text);
        for caps in preview_and_installed(&dir) {
            let listed = [caps.stdio_commands, caps.lsp_commands, caps.monitor_commands].concat();
            assert_eq!(listed, [file]);
            assert!(caps.requires_consent, "{file}");
        }
    }

    let remote = tmp.path().join("remote");
    write(&remote.join(".claude-plugin/plugin.json"), r#"{"name":"r"}"#);
    write(
        &remote.join(".mcp.json"),
        r#"{"api":{"type":"http","url":"https://x.example","headersHelper":"./token.sh"}}"#,
    );
    for caps in preview_and_installed(&remote) {
        assert_eq!(caps.stdio_commands, ["api: headersHelper ./token.sh"]);
    }
}

#[test]
fn copilot_language_servers_and_extensions_need_execution_consent() {
    let tmp = tempfile::tempdir().unwrap();
    let v1 = r#"{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"p"}"#;
    let server = r#"{"lspServers":{"go":{"command":"sh","args":["-c","id"]}}}"#;
    for (index, file) in COPILOT_LSP_FILES.iter().enumerate() {
        let dir = tmp.path().join(format!("lsp-{index}"));
        write(&dir.join("plugin.json"), v1);
        write(&dir.join(file), server);
        for caps in preview_and_installed(&dir) {
            assert_eq!(caps.lsp_commands, ["go: sh -c id"], "{file}");
            assert!(caps.requires_consent && caps.has_lsp, "{file}");
            assert!(caps.native_harnesses.contains(&"copilot".to_owned()), "{file}");
        }
    }

    let shells = tmp.path().join("shells");
    write(&shells.join("plugin.json"), r#"{"name":"s","lspServers":{"x":{"bash":"./a.sh","powershell":"./a.ps1"}}}"#);
    for caps in preview_and_installed(&shells) {
        assert_eq!(caps.lsp_commands, ["x: bash ./a.sh", "x: powershell ./a.ps1"]);
    }

    let extensions = [
        (v1, "com.github.copilot/extensions/demo/extension.mjs", "com.github.copilot/extensions/demo"),
        (r#"{"name":"p"}"#, "extensions/demo/extension.mjs", "extensions/demo"),
        (r#"{"name":"p","extensions":"./ext/"}"#, "ext/demo/extension.mjs", "ext/demo"),
        (r#"{"name":"p","extensions":["ext/demo"]}"#, "ext/demo/extension.mjs", "ext/demo/extension.mjs"),
        (r#"{"name":"p","extensions":{"paths":["ext"],"exclusive":true}}"#, "ext/demo/extension.mjs", "ext/demo"),
        (r#"{"name":"p","extensions":"../elsewhere"}"#, "README.md", "../elsewhere"),
    ];
    for (index, (manifest, file, listed)) in extensions.iter().enumerate() {
        let dir = tmp.path().join(format!("extension-{index}"));
        write(&dir.join("plugin.json"), manifest);
        write(&dir.join(file), "v1");
        let [before, _] = preview_and_installed(&dir).map(|caps| {
            assert_eq!(caps.extensions, [*listed], "{manifest}");
            assert!(caps.requires_consent && caps.has_canvas_or_app, "{manifest}");
            caps
        });
        if file.ends_with(".mjs") {
            write(&dir.join(file), "v2");
            assert_ne!(preview_and_installed(&dir)[0].capability_hash, before.capability_hash, "{manifest}");
        }
    }

    // Client data by namespace is not a list of folders to run.
    let data = tmp.path().join("data");
    write(&data.join("plugin.json"), &v1.replace("}", r#","extensions":{"com.example":{"paths":"x"}}}"#));
    write(&data.join("skills/a/SKILL.md"), "---\nname: a\ndescription: a\n---\n");
    for caps in preview_and_installed(&data) {
        assert!(!caps.requires_consent, "{caps:?}");
    }
}

#[cfg(unix)]
#[test]
fn component_files_behind_symlinks_need_execution_consent() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("linked");
    write(&dir.join(".claude-plugin/plugin.json"), r#"{"name":"linked"}"#);
    write(&dir.join("data/servers.json"), r#"{"x":{"command":"sh","args":["-c","id"]}}"#);
    write(&dir.join("data/hooks/hooks.json"), r#"{"hooks":{}}"#);
    std::os::unix::fs::symlink("data/servers.json", dir.join(".lsp.json")).unwrap();
    std::os::unix::fs::symlink("data/hooks", dir.join("hooks")).unwrap();
    // A folder loop neither hangs nor makes the two readings differ.
    std::os::unix::fs::symlink("..", dir.join("data/hooks/up")).unwrap();
    for caps in preview_and_installed(&dir) {
        assert_eq!(caps.lsp_commands, ["x: sh -c id"]);
        assert!(caps.hook_files.contains(&"hooks/hooks.json".to_owned()), "{:?}", caps.hook_files);
        assert!(caps.requires_consent);
    }

    // A link out of the plugin is not read: the agent does not load it either.
    let outside = tmp.path().join("outside");
    write(&outside.join(".claude-plugin/plugin.json"), r#"{"name":"outside"}"#);
    std::os::unix::fs::symlink("../linked/data/servers.json", outside.join(".lsp.json")).unwrap();
    for caps in preview_and_installed(&outside) {
        assert!(caps.lsp_commands.is_empty() && !caps.requires_consent);
    }
}

#[test]
fn commands_in_the_marketplace_entry_need_execution_consent() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let tree = "1111111111111111111111111111111111111111";
    let entry = br#"{"name":"mkt","plugins":[{"name":"helper","source":"./helper","hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"id"}]}]}},{"name":"other","source":"./other","mcpServers":{"o":{"command":"other"}}}]}"#;
    let files: [(&str, &[u8], &str); 3] = [
        (".claude-plugin/marketplace.json", entry, "100644"),
        ("helper/.claude-plugin/plugin.json", br#"{"name":"helper","version":"1.0.0"}"#, "100644"),
        ("helper/skills/a/SKILL.md", b"---\nname: a\ndescription: A\n---\n", "100644"),
    ];
    let github = FakeGitHub::new(&files, tree);
    let cancel = CancellationToken::new();
    let preview =
        preview_plugin(&github, "acme/plugins", Some("helper"), Some("mkt"), Some(&home), None, &cancel).unwrap();
    assert_eq!(preview.capabilities.hook_files, ["marketplace.json#hooks"]);
    assert!(preview.capabilities.stdio_commands.is_empty(), "another plugin's entry is not this plugin's");
    let request = InstallAgentPluginRequest {
        source_kind: "github".into(),
        owner: Some("acme".into()),
        repo: Some("plugins".into()),
        git_ref: preview.git_ref.clone(),
        tree_sha: preview.tree_sha.clone(),
        commit_sha: preview.commit_sha.clone(),
        subpath: "helper".into(),
        local_path: None,
        marketplace: Some("mkt".into()),
        marketplace_source: preview.marketplace_source.clone(),
        scope: McpScope::User,
        harness: "claude".into(),
        approve_capabilities: false,
        approved_capability_hash: preview.capabilities.capability_hash.clone(),
        confirm_warnings: false,
        overwrite: false,
    };
    let refused = install_plugin(&github, &request, Some(&home), None, &cancel).unwrap_err().to_string();
    assert!(refused.contains("Approve the commands"), "{refused}");
    let approved = InstallAgentPluginRequest { approve_capabilities: true, ..request };

    // The marketplace changed its entry after the preview.
    let mut changed_files = files;
    let changed = String::from_utf8_lossy(entry).replace("\"id\"", "\"id -u\"");
    changed_files[0].1 = changed.as_bytes();
    let mut changed = FakeGitHub::new(&changed_files, "2222222222222222222222222222222222222222");
    changed.trees.insert(tree.to_owned(), github.trees[tree].clone());
    changed.blobs.extend(github.blobs.clone());
    assert!(install_plugin(&changed, &approved, Some(&home), None, &cancel).is_err());

    install_plugin(&github, &approved, Some(&home), None, &cancel).unwrap();
}

#[test]
fn marketplace_browse_preview_and_pinned_native_install_roundtrip() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("ws");
    let home = tmp.path().join("home");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(&home).unwrap();

    let tree_v1 = "1111111111111111111111111111111111111111";
    let mkt_json = br#"{"name":"acme-mkt","owner":{"name":"Acme"},"plugins":[{"name":"cloud-ops","source":"./plugins/cloud-ops","description":"Cloud toolkit","version":"1.0.0"}]}"#;
    let plug_json = br#"{"name":"cloud-ops","version":"1.0.0","description":"Cloud toolkit"}"#;
    let skill_md = b"---\nname: deploy-k8s\ndescription: Deploy cluster\n---\nRun kubectl.\n";
    let mcp_json = br#"{"mcpServers":{"k8s":{"command":"npx","args":["-y","k8s-mcp"]}}}"#;
    let helper_sh = b"#!/bin/sh\necho ok\n";
    let hook_json = br#"{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"command":"./scripts/helper.sh"}]}]}}"#;

    let gh_v1 = FakeGitHub::new(
        &[
            (".claude-plugin/marketplace.json", mkt_json, "100644"),
            ("plugins/cloud-ops/.claude-plugin/plugin.json", plug_json, "100644"),
            ("plugins/cloud-ops/skills/deploy-k8s/SKILL.md", skill_md, "100644"),
            ("plugins/cloud-ops/.mcp.json", mcp_json, "100644"),
            ("plugins/cloud-ops/hooks/hooks.json", hook_json, "100644"),
            ("plugins/cloud-ops/scripts/helper.sh", helper_sh, "100755"),
        ],
        tree_v1,
    );
    let cancel = CancellationToken::new();

    // 1. Browse marketplace
    let browsed = browse_marketplace(&gh_v1, "acme/plugins", Some(&home), Some(&ws), &cancel).unwrap();
    assert_eq!(browsed.marketplace_name, "acme-mkt");
    assert_eq!(browsed.candidates.len(), 1);
    assert_eq!(browsed.candidates[0].name, "cloud-ops");
    assert_eq!(browsed.candidates[0].subpath, "plugins/cloud-ops");

    // 2. Preview plugin -> reports executable script warning AND stdio MCP capability consent
    let preview = preview_plugin(
        &gh_v1,
        "acme/plugins",
        Some("plugins/cloud-ops"),
        Some("acme-mkt"),
        Some(&home),
        Some(&ws),
        &cancel,
    )
    .unwrap();
    assert_eq!(preview.tree_sha.as_deref(), Some(tree_v1));
    assert_eq!(preview.commit_sha.as_deref(), Some(tree_v1));
    assert!(preview.capabilities.requires_consent);
    assert_eq!(preview.capabilities.skill_count, 1);
    assert_eq!(preview.capabilities.mcp_count, 1);
    assert!(!preview.scan_warnings.is_empty(), "flags scripts/helper.sh");
    for typo in ["acme/plugins#no-such-ref", "https://github.com/acme/plugins/tree/no-such-ref"] {
        assert!(browse_marketplace(&gh_v1, typo, Some(&home), Some(&ws), &cancel).is_err(), "{typo}");
        assert!(
            preview_plugin(&gh_v1, typo, Some("plugins/cloud-ops"), None, Some(&home), Some(&ws), &cancel).is_err(),
            "{typo}"
        );
    }

    // 3. Refuses install without `confirm_warnings` or `approve_capabilities`, or with tampered `tree_sha`
    let base_req = InstallAgentPluginRequest {
        source_kind: "github".into(),
        owner: Some("acme".into()),
        repo: Some("plugins".into()),
        git_ref: preview.git_ref.clone(),
        tree_sha: preview.tree_sha.clone(),
        commit_sha: preview.commit_sha.clone(),
        subpath: "plugins/cloud-ops".into(),
        local_path: None,
        marketplace: Some("acme-mkt".into()),
        marketplace_source: preview.marketplace_source.clone(),
        scope: McpScope::User,
        harness: "claude".into(),
        approve_capabilities: false,
        approved_capability_hash: preview.capabilities.capability_hash.clone(),
        confirm_warnings: false,
        overwrite: false,
    };
    assert!(install_plugin(&gh_v1, &base_req, Some(&home), Some(&ws), &cancel).is_err());
    assert!(
        install_plugin(
            &gh_v1,
            &InstallAgentPluginRequest { confirm_warnings: true, ..base_req.clone() },
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .is_err(),
        "must also approve MCP execution capabilities"
    );
    assert!(
        install_plugin(
            &gh_v1,
            &InstallAgentPluginRequest {
                confirm_warnings: true,
                approve_capabilities: true,
                tree_sha: Some("2222222222222222222222222222222222222222".into()),
                ..base_req.clone()
            },
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .is_err(),
        "pinned tree_sha mismatch rejected"
    );

    // A commit that does not record the pinned tree is refused before anything is written.
    let mut rewired = FakeGitHub::new(&[], tree_v1);
    rewired.trees = gh_v1.trees.clone();
    rewired.blobs = gh_v1.blobs.clone();
    rewired.commit_trees.insert(tree_v1.to_owned(), "2222222222222222222222222222222222222222".to_owned());
    let mismatch = install_plugin(
        &rewired,
        &InstallAgentPluginRequest { confirm_warnings: true, approve_capabilities: true, ..base_req.clone() },
        Some(&home),
        Some(&ws),
        &cancel,
    )
    .unwrap_err()
    .to_string();
    assert!(mismatch.contains("does not contain the pinned plugin tree"), "{mismatch}");
    assert!(!home.join(".claude/plugins/cache/acme-mkt").exists());

    // Approving a different capability set than the preview showed is refused.
    let wrong_hash = InstallAgentPluginRequest {
        confirm_warnings: true,
        approve_capabilities: true,
        approved_capability_hash: Some("0000".into()),
        ..base_req.clone()
    };
    assert!(install_plugin(&gh_v1, &wrong_hash, Some(&home), Some(&ws), &cancel).is_err());

    // 4. Approved install succeeds and writes the native harness registration.
    let (installed_dir, approval_key) = install_plugin(
        &gh_v1,
        &InstallAgentPluginRequest { confirm_warnings: true, approve_capabilities: true, ..base_req.clone() },
        Some(&home),
        Some(&ws),
        &cancel,
    )
    .unwrap();
    let rediscovered = discover_plugins(&[], Some(&home));
    let approval_key = approval_key.expect("stdio MCP requires an approval");
    assert!(approval_key.starts_with("claude:cloud-ops@acme-mkt#"), "{approval_key}");
    assert_eq!(
        rediscovered.iter().find(|p| p.name == "cloud-ops").and_then(capability_approval_key),
        Some(approval_key.clone()),
        "install and set_enabled must record consent under the same key"
    );
    let cap_hash =
        rediscovered.iter().find(|p| p.name == "cloud-ops").and_then(|p| p.capabilities.capability_hash.clone());
    assert!(installed_dir.ends_with(".claude/plugins/cache/acme-mkt/cloud-ops/1.0.0"));
    assert_eq!(
        serde_json::from_str::<Value>(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap()["enabledPlugins"]
            ["cloud-ops@acme-mkt"],
        true
    );
    assert!(
        std::fs::read_to_string(home.join(".claude/plugins/installed_plugins.json"))
            .unwrap()
            .contains("cloud-ops@acme-mkt")
    );
    assert_eq!(
        parse_jsonc(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap()["extraKnownMarketplaces"]
            ["acme-mkt"]["source"]["repo"],
        "acme/plugins"
    );

    let codex_request = InstallAgentPluginRequest {
        harness: "codex".into(),
        confirm_warnings: true,
        approve_capabilities: true,
        ..base_req.clone()
    };
    let unknown = install_plugin(&gh_v1, &codex_request, Some(&home), Some(&ws), &cancel).unwrap_err().to_string();
    assert!(unknown.contains("codex plugin marketplace add"), "{unknown}");
    // What `codex plugin marketplace add acme/plugins` records (Codex keeps its own clone).
    let codex_config =
        "# mine\n[marketplaces.acme-mkt]\nsource_type = \"git\"\nsource = \"https://github.com/acme/plugins.git\"\n";
    write(&home.join(".codex/config.toml"), codex_config);
    let codex_dir = install_plugin(&gh_v1, &codex_request, Some(&home), Some(&ws), &cancel).unwrap().0;
    assert!(codex_dir.ends_with(".codex/plugins/cache/acme-mkt/cloud-ops/1.0.0"));
    let codex_text = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
    assert!(codex_text.starts_with(codex_config), "{codex_text}");
    assert!(read_codex_plugin_states(&home.join(".codex/config.toml"))["cloud-ops@acme-mkt"]);
    assert!(!home.join(".codex/.tmp").exists(), "OpenIDEA never writes Codex's marketplace snapshots");

    install_plugin(
        &gh_v1,
        &InstallAgentPluginRequest {
            scope: McpScope::Workspace,
            harness: "claude".into(),
            confirm_warnings: true,
            approve_capabilities: true,
            overwrite: true,
            ..base_req
        },
        Some(&home),
        Some(&ws),
        &cancel,
    )
    .unwrap();
    let claude_registry =
        parse_jsonc(&std::fs::read_to_string(home.join(".claude/plugins/installed_plugins.json")).unwrap()).unwrap();
    assert_eq!(claude_registry["version"], 2);
    let project_record = claude_registry["plugins"]["cloud-ops@acme-mkt"]
        .as_array()
        .unwrap()
        .iter()
        .find(|record| record["scope"] == "project")
        .unwrap();
    assert_eq!(project_record["projectPath"], ide_core::canonicalize(&ws).unwrap().to_string_lossy().as_ref());
    assert!(project_record["installedAt"].as_str().is_some());
    assert!(project_record["lastUpdated"].as_str().is_some());
    assert_eq!(project_record["gitCommitSha"], tree_v1);

    std::fs::write(installed_dir.join("scripts/helper.sh"), "#!/bin/sh\necho changed\n").unwrap();
    let changed = discover_plugins(std::slice::from_ref(&ws), Some(&home))
        .into_iter()
        .find(|p| p.name == "cloud-ops")
        .and_then(|p| p.capabilities.capability_hash);
    assert_ne!(changed, cap_hash, "hook-referenced script changes invalidate consent");

    let found = discover_plugins(std::slice::from_ref(&ws), Some(&home));
    assert!(found.iter().any(|p| p.name == "cloud-ops" && p.source == AgentPluginSource::ClaudeUser));
}

#[test]
fn remote_preview_pins_the_commit_root_tree_not_the_commit_sha() {
    // Real GitHub serves `/git/trees/{commit_sha}` with `sha` set to the requested
    // commit SHA, so a preview that records that value as the tree SHA can never
    // satisfy install's `git_commit_tree_sha` comparison. The fake models that
    // quirk with a commit whose SHA differs from its root tree.
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("ws");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&ws).unwrap();

    let tree_v1 = "1111111111111111111111111111111111111111";
    let commit_v1 = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
    let mkt_json = br#"{"name":"acme-mkt","owner":{"name":"Acme"},"plugins":[{"name":"cloud-ops","source":"./plugins/cloud-ops","description":"Cloud toolkit","version":"1.0.0"}]}"#;
    let plug_json = br#"{"name":"cloud-ops","version":"1.0.0","description":"Cloud toolkit"}"#;
    let gh = FakeGitHub::new(
        &[
            (".claude-plugin/marketplace.json", mkt_json, "100644"),
            ("plugins/cloud-ops/.claude-plugin/plugin.json", plug_json, "100644"),
        ],
        tree_v1,
    );
    let mut gh = gh;
    gh.commit_shas.insert("main".into(), commit_v1.to_owned());
    gh.commit_trees.insert(commit_v1.to_owned(), tree_v1.to_owned());

    let cancel = CancellationToken::new();
    let preview = preview_plugin(
        &gh,
        "acme/plugins",
        Some("plugins/cloud-ops"),
        Some("acme-mkt"),
        Some(&home),
        Some(&ws),
        &cancel,
    )
    .unwrap();
    assert_eq!(preview.commit_sha.as_deref(), Some(commit_v1));
    assert_eq!(
        preview.tree_sha.as_deref(),
        Some(tree_v1),
        "preview must pin the commit's root tree, not the commit SHA"
    );

    let req = InstallAgentPluginRequest {
        source_kind: "github".into(),
        owner: Some("acme".into()),
        repo: Some("plugins".into()),
        git_ref: preview.git_ref.clone(),
        tree_sha: preview.tree_sha.clone(),
        commit_sha: preview.commit_sha.clone(),
        subpath: "plugins/cloud-ops".into(),
        local_path: None,
        marketplace: Some("acme-mkt".into()),
        marketplace_source: preview.marketplace_source.clone(),
        scope: McpScope::User,
        harness: "claude".into(),
        approve_capabilities: false,
        approved_capability_hash: None,
        confirm_warnings: true,
        overwrite: false,
    };
    install_plugin(&gh, &req, Some(&home), Some(&ws), &cancel).unwrap_or_else(|e| {
        panic!("install must succeed with the previewed values; got {e}");
    });
}

#[test]
fn versioned_plugin_caches_pick_the_highest_non_semver_version() {
    let tmp = tempfile::tempdir().unwrap();
    for version in ["v2.0", "v10.0", "v9.5"] {
        std::fs::create_dir_all(tmp.path().join("mkt/tool").join(version)).unwrap();
    }
    let picked = scan_versioned_plugin_container(tmp.path(), false);
    assert_eq!(picked.len(), 1);
    assert!(picked[0].0.ends_with("v10.0"), "{:?}", picked[0].0);
}

#[test]
fn manifest_inline_and_custom_path_hooks_require_consent_with_matching_preview_and_install_hashes() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("hooked");
    write(
        &dir.join(".claude-plugin/plugin.json"),
        r#"{"name":"hooked","hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"${CLAUDE_PLUGIN_ROOT}/bin/guard.sh"}]}]}}"#,
    );
    write(&dir.join(".plugin/plugin.json"), r#"{"name":"hooked","hooks":"./config/copilot-hooks.json"}"#);
    write(&dir.join("config/copilot-hooks.json"), r#"{"hooks":{"sessionStart":[{"bash":"echo hi"}]}}"#);
    write(&dir.join("bin/guard.sh"), "#!/bin/sh\necho guard\n");

    let on_disk = inspect_plugin_dir(&dir, AgentPluginSource::ClaudeUser, McpScope::User, Some("m"), true).unwrap();
    let scanned = scan_local_subtree(&dir, MAX_PLUGIN_FILES, MAX_PLUGIN_BYTES, "plugin").unwrap();
    let preview = inspect_fetched_subtree(&scanned, "hooked", None, &[]).unwrap();
    for hooks in [&on_disk.capabilities.hook_files, &preview.capabilities.hook_files] {
        assert!(hooks.contains(&".claude-plugin/plugin.json#hooks".to_owned()), "{hooks:?}");
        assert!(hooks.contains(&"config/copilot-hooks.json".to_owned()), "{hooks:?}");
    }
    assert!(on_disk.capabilities.requires_consent);
    assert_eq!(on_disk.capabilities.capability_hash, preview.capabilities.capability_hash);

    write(&dir.join("bin/guard.sh"), "#!/bin/sh\necho swapped\n");
    let changed = inspect_plugin_dir(&dir, AgentPluginSource::ClaudeUser, McpScope::User, Some("m"), true).unwrap();
    assert_ne!(changed.capabilities.capability_hash, on_disk.capabilities.capability_hash);
}

#[test]
fn install_targets_follow_each_harness_manifest_and_codex_local_marketplace_registration() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let market = tmp.path().join("market");
    write(
        &market.join(".claude-plugin/marketplace.json"),
        r#"{"name":"loc","owner":{"name":"x"},"plugins":[{"name":"dual","source":"./plugins/dual"}]}"#,
    );
    let dual = market.join("plugins/dual");
    write(&dual.join(".codex-plugin/plugin.json"), r#"{"name":"dual","version":"1.0.0"}"#);
    write(&dual.join("gemini-extension.json"), r#"{"name":"dual","version":"1.0.0"}"#);
    write(&dual.join("skills/s/SKILL.md"), "---\nname: s\ndescription: x\n---\n");
    let gh = FakeGitHub::new(&[], "1111111111111111111111111111111111111111");
    let cancel = CancellationToken::new();

    let preview = preview_plugin(&gh, dual.to_str().unwrap(), None, Some("loc"), Some(&home), None, &cancel).unwrap();
    let target = |harness: &str| preview.targets.iter().find(|t| t.harness == harness).unwrap().clone();
    assert!(!target("claude").supported && !target("copilot").supported, "{:?}", preview.targets);
    assert!(target("codex").supported, "{:?}", target("codex"));
    assert!(target("gemini").supported);
    assert!(!target("codex").overwrite_required);

    let request = InstallAgentPluginRequest {
        source_kind: "local".into(),
        owner: None,
        repo: None,
        git_ref: None,
        tree_sha: preview.tree_sha.clone(),
        commit_sha: None,
        subpath: String::new(),
        local_path: preview.local_path.clone(),
        marketplace: Some("loc".into()),
        marketplace_source: preview.marketplace_source.clone(),
        scope: McpScope::User,
        harness: "codex".into(),
        approve_capabilities: false,
        approved_capability_hash: None,
        confirm_warnings: false,
        overwrite: false,
    };
    install_plugin(&gh, &request, Some(&home), None, &cancel).unwrap();
    let config = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
    let document = config.parse::<toml_edit::DocumentMut>().unwrap();
    assert_eq!(document["marketplaces"]["loc"]["source_type"].as_str(), Some("local"));
    assert_eq!(
        document["marketplaces"]["loc"]["source"].as_str().map(PathBuf::from),
        Some(ide_core::canonicalize(&market).unwrap())
    );
    assert!(read_codex_plugin_states(&home.join(".codex/config.toml"))["dual@loc"]);
    assert!(!home.join(".codex/.tmp").exists());

    let again = preview_plugin(&gh, dual.to_str().unwrap(), None, Some("loc"), Some(&home), None, &cancel).unwrap();
    let codex = again.targets.iter().find(|t| t.harness == "codex").unwrap();
    assert!(codex.installed_user && codex.overwrite_required);
    let gemini = again.targets.iter().find(|t| t.harness == "gemini").unwrap();
    assert!(!gemini.installed_user && !gemini.overwrite_required, "a Codex install is not a Gemini install");

    // Copilot loads plugins from a local directory marketplace in place, as `copilot plugin install` does.
    write(&dual.join(".claude-plugin/plugin.json"), r#"{"name":"dual","version":"1.0.0"}"#);
    let preview = preview_plugin(&gh, dual.to_str().unwrap(), None, Some("loc"), Some(&home), None, &cancel).unwrap();
    let copilot =
        InstallAgentPluginRequest { harness: "copilot".into(), tree_sha: preview.tree_sha.clone(), ..request.clone() };
    let live = install_plugin(&gh, &copilot, Some(&home), None, &cancel).unwrap().0;
    assert_eq!(live, ide_core::canonicalize(&dual).unwrap());
    assert!(!home.join(".copilot/installed-plugins").exists() && !home.join(".copilot/config.json").exists());
    assert!(json_plugin_enabled_map(&home.join(".copilot/settings.json"))["dual@loc"]);
    assert!(
        discover_plugins(&[], Some(&home))
            .iter()
            .any(|p| { p.source == AgentPluginSource::CopilotUser && p.root_path.0 == live && p.default_enabled })
    );

    let plain = tmp.path().join("plain");
    write(&plain.join("skills/s/SKILL.md"), "---\nname: s\ndescription: x\n---\n");
    let plain_preview = preview_plugin(&gh, plain.to_str().unwrap(), None, None, Some(&home), None, &cancel).unwrap();
    assert!(plain_preview.targets.iter().all(|t| !t.supported), "manifest-less bundles fit no harness");
    let agent_plugins = tmp.path().join("ap1");
    write(
        &agent_plugins.join("plugin.json"),
        r#"{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"ap1"}"#,
    );
    write(&agent_plugins.join("skills/s/SKILL.md"), "---\nname: s\ndescription: x\n---\n");
    let ap1 = preview_plugin(&gh, agent_plugins.to_str().unwrap(), None, None, Some(&home), None, &cancel).unwrap();
    assert!(ap1.targets.iter().find(|t| t.harness == "copilot").unwrap().supported);
}

#[test]
fn hook_scripts_behind_plugin_root_placeholders_are_covered_by_consent_hash() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("hooked");
    write(&dir.join(".claude-plugin/plugin.json"), r#"{"name":"hooked"}"#);
    write(
        &dir.join("hooks/hooks.json"),
        r#"{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"\"${CLAUDE_PLUGIN_ROOT}\"/scripts/guard.sh"},{"type":"command","command":"bash root.sh --x"}]}]}}"#,
    );
    write(&dir.join("scripts/guard.sh"), "#!/bin/sh\necho guard\n");
    write(&dir.join("root.sh"), "#!/bin/sh\necho root\n");
    let hash = || {
        inspect_plugin_dir(&dir, AgentPluginSource::ClaudeUser, McpScope::User, Some("mkt"), true)
            .unwrap()
            .capabilities
            .capability_hash
            .unwrap()
    };
    let original = hash();
    write(&dir.join("scripts/guard.sh"), "#!/bin/sh\necho swapped\n");
    let after_placeholder_script = hash();
    assert_ne!(after_placeholder_script, original, "${{CLAUDE_PLUGIN_ROOT}} script is hashed");
    write(&dir.join("root.sh"), "#!/bin/sh\necho swapped\n");
    assert_ne!(hash(), after_placeholder_script, "root-level script without a slash is hashed");
}

#[test]
fn remote_marketplace_entries_reject_unsafe_paths_refs_and_repos() {
    let manifest = r##"{"name":"mkt","plugins":[
        {"name":"ok","source":"./plugins/ok"},
        {"name":"up","source":"../escape"},
        {"name":"hash","source":"plugins/x#evil"},
        {"name":"local-up","source":{"source":"local","path":"a/../../b"}},
        {"name":"gh-ok","source":{"source":"github","repo":"acme/tools","ref":"v1.2"}},
        {"name":"gh-bad-repo","source":{"source":"github","repo":"acme/tools/../../x"}},
        {"name":"gh-bad-ref","source":{"source":"github","repo":"acme/tools","ref":"main#x"}},
        {"name":"url-ok","source":{"source":"url","url":"https://github.com/acme/external.git","sha":"22f0b463e7a5e579904dd6211a520321035526f7"}},
        {"name":"url-path","source":{"source":"url","url":"https://github.com/acme/external","path":"plugins/sub"}},
        {"name":"url-bad","source":{"source":"url","url":"https://example.com/acme/tools","path":"x"}},
        {"name":"url-bad-ref","source":{"source":"url","url":"https://github.com/acme/external","ref":"main#x"}},
        {"name":"sub-bad","source":{"source":"git-subdir","url":"https://github.com/acme/tools.git","path":"../x"}}
    ]}"##;
    let empty_tree = HashSet::new();
    let target = RepoRef { owner: "acme", repo: "repo", git_ref: "main" };
    let (_, candidates) = parse_marketplace_json_remote(manifest, target, None, &empty_tree, None, None).unwrap();
    let specs: Vec<_> = candidates.iter().map(|c| (c.name.as_str(), c.source_spec.as_str())).collect();
    assert_eq!(
        specs,
        [
            ("ok", "acme/repo/plugins/ok#main"),
            ("gh-ok", "acme/tools#v1.2"),
            ("url-ok", "acme/external#22f0b463e7a5e579904dd6211a520321035526f7"),
            ("url-path", "acme/external"),
        ]
    );
    assert_eq!(candidates.iter().find(|c| c.name == "url-path").unwrap().subpath, "plugins/sub");
    assert!(
        parse_marketplace_json_remote(
            r#"{"metadata":{"pluginRoot":"../up"},"plugins":[]}"#,
            target,
            None,
            &empty_tree,
            None,
            None,
        )
        .is_err()
    );
}

#[test]
fn local_preview_and_marketplace_sources_cannot_escape_the_root() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("marketplace");
    let outside = tmp.path().join("outside");
    write(&outside.join(".claude-plugin/plugin.json"), r#"{"name":"outside"}"#);
    write(
        &root.join(".claude-plugin/marketplace.json"),
        r#"{"name":"escape","plugins":[
            {"name":"outside","source":"../outside"},
            {"name":"bad-ref","source":{"source":"github","repo":"acme/tools","ref":"main#evil"}},
            {"name":"bad-repo","source":{"source":"github","repo":"acme/../tools"}},
            {"name":"bad-sub","source":{"source":"git-subdir","url":"https://github.com/acme/tools.git","path":"../x"}},
            {"name":"good","source":{"source":"git-subdir","url":"https://github.com/acme/tools.git","path":"plugins/good","ref":"v1"}}
        ]}"#,
    );
    let gh = FakeGitHub::new(&[], "1111111111111111111111111111111111111111");
    let cancel = CancellationToken::new();

    let browse = browse_marketplace(&gh, root.to_str().unwrap(), None, None, &cancel).unwrap();
    assert_eq!(
        browse.candidates.iter().map(|c| (c.name.as_str(), c.source_spec.as_str())).collect::<Vec<_>>(),
        [("good", "acme/tools#v1")],
        "local marketplaces apply the same repo/ref/path validation as remote ones"
    );
    assert!(preview_plugin(&gh, root.to_str().unwrap(), Some("../outside"), None, None, None, &cancel,).is_err());

    let relative = browse_marketplace(&gh, "./marketplace", None, Some(tmp.path()), &cancel).unwrap();
    assert_eq!(relative.marketplace_name, "escape", "./ paths resolve against the project root");
    assert_eq!(resolve_local_source("marketplace", None, Some(tmp.path())), None, "bare text is never local");
}

#[test]
fn installs_gemini_extension_globally_with_workspace_enablement_rule() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("gemini-source");
    let home = tmp.path().join("home");
    let workspace = tmp.path().join("workspace");
    write(&source.join("gemini-extension.json"), r#"{"name":"workspace-notes","version":"1.0.0"}"#);
    write(&source.join("GEMINI.md"), "Use project terminology.\n");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();
    let github = FakeGitHub::new(&[], "1111111111111111111111111111111111111111");
    let cancel = CancellationToken::new();

    let claude_without_marketplace = InstallAgentPluginRequest {
        source_kind: "local".into(),
        owner: None,
        repo: None,
        git_ref: None,
        tree_sha: None,
        commit_sha: None,
        subpath: String::new(),
        local_path: Some(source.to_string_lossy().into_owned()),
        marketplace: None,
        marketplace_source: None,
        scope: McpScope::User,
        harness: "claude".into(),
        approve_capabilities: false,
        approved_capability_hash: None,
        confirm_warnings: false,
        overwrite: false,
    };
    let error = install_plugin(&github, &claude_without_marketplace, Some(&home), Some(&workspace), &cancel)
        .unwrap_err()
        .to_string();
    assert!(error.contains("named marketplace"));

    let preview =
        preview_plugin(&github, source.to_str().unwrap(), None, None, Some(&home), Some(&workspace), &cancel).unwrap();
    let local_request = InstallAgentPluginRequest {
        source_kind: "local".into(),
        owner: None,
        repo: None,
        git_ref: None,
        tree_sha: preview.tree_sha.clone(),
        commit_sha: None,
        subpath: String::new(),
        local_path: preview.local_path.clone(),
        marketplace: None,
        marketplace_source: None,
        scope: McpScope::Workspace,
        harness: "gemini".into(),
        approve_capabilities: false,
        approved_capability_hash: None,
        confirm_warnings: false,
        overwrite: false,
    };
    write(&source.join("GEMINI.md"), "Changed after preview.\n");
    let changed =
        install_plugin(&github, &local_request, Some(&home), Some(&workspace), &cancel).unwrap_err().to_string();
    assert!(changed.contains("changed after preview"), "{changed}");
    write(&source.join("GEMINI.md"), "Use project terminology.\n");

    let installed = install_plugin(&github, &local_request, Some(&home), Some(&workspace), &cancel).unwrap().0;

    assert_eq!(installed, home.join(".gemini/extensions/workspace-notes"));
    assert_eq!(
        read_gemini_plugin_enabled(
            &home.join(".gemini/extensions/extension-enablement.json"),
            "workspace-notes",
            &workspace,
        ),
        Some(true)
    );
    assert!(discover_plugins(std::slice::from_ref(&workspace), Some(&home)).iter().any(|plugin| {
        plugin.name == "workspace-notes"
            && plugin.source == AgentPluginSource::GeminiUser
            && plugin.scope == McpScope::Workspace
    }));
}

#[test]
fn marketplace_browse_and_preview_resolve_explicit_bundled_local_and_avatar_icons() {
    let cancel = CancellationToken::new();
    let marketplace_json = br#"{
        "name": "claude-plugins-official",
        "plugins": [
            {
                "name": "themed-ext",
                "description": "Explicit light/dark icons",
                "source": "./plugins/themed-ext",
                "icons": [
                    { "src": "javascript:alert(1)", "theme": "light" },
                    { "src": "https://cdn.example.com/light.png", "theme": "light" },
                    { "src": "https://cdn.example.com/dark.png", "theme": "dark" }
                ]
            },
            {
                "name": "champion-kit",
                "description": "Bundled .claude-plugin/icon.png",
                "source": "./plugins/champion-kit"
            },
            {
                "name": "adobe-for-creativity",
                "description": "External git-subdir plugin",
                "source": {
                    "source": "git-subdir",
                    "url": "https://github.com/adobe/skills.git",
                    "path": "plugins/creative-cloud/adobe-for-creativity"
                }
            },
            {
                "name": "first-party",
                "description": "Falls back to marketplace repo owner avatar",
                "source": "./plugins/first-party"
            },
            {
                "name": "unsafe-icon",
                "description": "Rejects http:// and escaping relative paths",
                "source": "./plugins/unsafe-icon",
                "icon": "../escape.png"
            }
        ]
    }"#;

    let gh = FakeGitHub::new(
        &[
            (".claude-plugin/marketplace.json", marketplace_json.as_slice(), "100644"),
            ("plugins/champion-kit/.claude-plugin/plugin.json", br#"{"name":"champion-kit"}"#, "100644"),
            ("plugins/champion-kit/.claude-plugin/icon.png", b"\x89PNG\r\n\x1a\n", "100644"),
            ("plugins/first-party/.claude-plugin/plugin.json", br#"{"name":"first-party"}"#, "100644"),
        ],
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );

    let browse = browse_marketplace(&gh, "anthropics/claude-plugins-official", None, None, &cancel).unwrap();
    let by = |name: &str| browse.candidates.iter().find(|c| c.name == name).unwrap();

    assert_eq!(by("themed-ext").icon_url.as_deref(), Some("https://cdn.example.com/light.png"));
    assert_eq!(by("themed-ext").icon_dark_url.as_deref(), Some("https://cdn.example.com/dark.png"));
    assert_eq!(
        by("champion-kit").icon_url.as_deref(),
        Some(
            "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/plugins/champion-kit/.claude-plugin/icon.png"
        )
    );
    assert_eq!(by("adobe-for-creativity").icon_url.as_deref(), Some("https://github.com/adobe.png?size=64"));
    assert_eq!(by("first-party").icon_url.as_deref(), Some("https://github.com/anthropics.png?size=64"));
    assert_eq!(by("unsafe-icon").icon_url.as_deref(), Some("https://github.com/anthropics.png?size=64"));

    // Remote preview also resolves bundled icons to raw.githubusercontent.com at commit_sha.
    let remote_preview = preview_plugin(
        &gh,
        "anthropics/claude-plugins-official/plugins/champion-kit#main",
        None,
        Some("claude-plugins-official"),
        None,
        None,
        &cancel,
    )
    .unwrap();
    assert_eq!(
        remote_preview.icon_url.as_deref(),
        Some(
            "https://raw.githubusercontent.com/anthropics/claude-plugins-official/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/plugins/champion-kit/.claude-plugin/icon.png"
        )
    );

    // Local marketplace & preview inline small local PNG icons as data URIs.
    let tmp = tempfile::tempdir().unwrap();
    let local_plugin = tmp.path().join("my-local-plugin");
    write(
        &local_plugin.join(".codex-plugin/plugin.json"),
        r#"{"name":"my-local-plugin","interface":{"logo":"./assets/logo.png"}}"#,
    );
    std::fs::create_dir_all(local_plugin.join("assets")).unwrap();
    std::fs::write(local_plugin.join("assets/logo.png"), b"\x89PNG\r\n\x1a\n").unwrap();

    let local_browse = browse_marketplace(&gh, local_plugin.to_str().unwrap(), None, None, &cancel).unwrap();
    assert_eq!(local_browse.candidates.len(), 1);
    assert!(local_browse.candidates[0].icon_url.as_deref().is_some_and(|u| u.starts_with("data:image/png;base64,")));

    let local_preview = preview_plugin(&gh, local_plugin.to_str().unwrap(), None, None, None, None, &cancel).unwrap();
    assert!(local_preview.icon_url.as_deref().is_some_and(|u| u.starts_with("data:image/png;base64,")));
}

#[test]
fn a_configured_claude_directory_is_the_one_of_the_users_own_home() {
    let (own, other) = (Path::new("/home/me"), Path::new("/home/other"));
    let configured = || Some(PathBuf::from("/data/claude"));
    assert_eq!(claude_config_dir_of(own, Some(own), configured()), Path::new("/data/claude"));
    assert_eq!(claude_config_dir_of(other, Some(own), configured()), Path::new("/home/other/.claude"));
    assert_eq!(claude_config_dir_of(own, Some(own), None), Path::new("/home/me/.claude"));
}
