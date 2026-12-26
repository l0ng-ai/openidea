//! The cancellable code-action query joins plugin actions with the servers' like `lsp_code_actions`.
use crate::common;

use ide_core::error::ErrorKind;
use ide_core::{Pos, Range, RequestId};
use ide_host::plugins::{Consent, PluginHost, set_editor_providers};
use ide_host::{Host, HostConfig, ops};
use ide_plugin::Limits;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The shared misbehave component declared as a code-action provider for plain text.
fn provider(dir: &Path) -> PathBuf {
    let pkg = dir.join("misbehave-actions");
    std::fs::create_dir_all(pkg.join("dist")).unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/misbehave");
    std::fs::copy(fixture.join("dist/plugin.wasm"), pkg.join("dist/plugin.wasm")).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        "\
id = \"misbehave\"
name = \"Misbehave\"
version = \"0.0.2\"
engines.openidea = \"^1.0\"
wasm = \"dist/plugin.wasm\"

[capabilities]
required = [\"project.read\"]

[[contributes.providers]]
kinds = [\"code-actions\"]
languages = [\"plaintext\"]
",
    )
    .unwrap();
    pkg
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn code_action_query_merges_and_filters_plugin_actions() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let file = root.join("a.txt");
    std::fs::write(&file, "lazy").unwrap();
    let host = Host::new(HostConfig { local_data_dir: root.join("local"), ..common::host_config(&root) });
    let project = host.open_light("main", &file).unwrap();
    let plugins = Arc::new(
        PluginHost::new(
            root.join("plugins"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { edit_soft: Duration::from_secs(3), edit_hard: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    plugins.set_project_policy(Arc::new(|_| true));
    plugins.install_from_dir(&provider(&root), &Consent::all()).unwrap();
    set_editor_providers(Some(&plugins));
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            set_editor_providers(None);
        }
    }
    let _clear = Clear;
    let doc = project.documents.open(&file).unwrap();
    let range = Range::new(Pos::new(0, 0), Pos::new(0, 4));

    // No language server answers, so the plugin's quick fix alone is returned.
    let query = ops::lsp::lsp_code_action_query(&host, "main", RequestId(1), doc.id, range, vec![]).await.unwrap();
    let titles: Vec<&str> = query.actions.iter().map(|a| a.title.as_str()).collect();
    assert_eq!(titles, ["Fix later"]);

    // The plugin's action is a `quickfix`: asking only for refactorings filters it out.
    let err = ops::lsp::lsp_code_action_query(&host, "main", RequestId(2), doc.id, range, vec!["refactor".into()])
        .await
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    let query = ops::lsp::lsp_code_action_query(&host, "main", RequestId(3), doc.id, range, vec!["quickfix".into()])
        .await
        .unwrap();
    assert_eq!(query.actions.len(), 1);
}
