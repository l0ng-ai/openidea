//! API 1.21 `completion-resolve-provider`: listing items with opaque `data`, capability
//! enforcement inside lazy `resolve`, and resolving detail/docs/additional_edits on focus.
use crate::common;

use ide_core::{Pos, RequestId};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost, set_editor_providers};
use ide_host::{Host, HostConfig, ops};
use ide_plugin::Limits;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/completion-resolve")
}

struct Clear;
impl Drop for Clear {
    fn drop(&mut self) {
        set_editor_providers(None);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn completion_resolve_preserves_data_and_resolves_with_capabilities() {
    let _providers = crate::common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let file = root.join("query.txt");
    std::fs::write(&file, "select").unwrap();
    std::fs::write(root.join("detail.txt"), "SELECT * FROM users").unwrap();

    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    let doc = ops::doc::doc_open(&host, "main", file).await.unwrap();

    // 1. Without `project.read`: listing returns item with `data`, resolve is denied.
    let denied = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins-denied"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits {
                timeout: Duration::from_secs(5),
                edit_soft: Duration::from_secs(3),
                edit_hard: Duration::from_secs(5),
                ..Default::default()
            },
        )
        .unwrap(),
    );
    denied.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    denied.install_from_dir(&fixture(), &Consent { optional: vec![], signer_change: true }).unwrap();
    set_editor_providers(Some(&denied));
    let _clear = Clear;

    let list =
        ops::lsp::lsp_completion(&host, "main", RequestId(1), doc.id, Pos::new(0, 6), None, ops::Channel::new(|_| {}))
            .await
            .unwrap();
    let item = list.items.into_iter().find(|i| i.label == "selectByKey").expect("plugin completion item");
    assert!(item.data.is_some(), "expected opaque resolve token");
    assert!(item.detail.is_none());
    let denied_resolve = ops::lsp::lsp_resolve_completion(&host, "main", doc.id, item).await;
    assert!(denied_resolve.is_err(), "resolve requiring ungranted project.read must fail");

    // 2. With `project.read` granted: `resolve` reads detail.txt and enriches item.
    set_editor_providers(None);
    let granted = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins-granted"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits {
                timeout: Duration::from_secs(5),
                edit_soft: Duration::from_secs(3),
                edit_hard: Duration::from_secs(5),
                ..Default::default()
            },
        )
        .unwrap(),
    );
    granted.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    granted.install_from_dir(&fixture(), &Consent::all()).unwrap();
    set_editor_providers(Some(&granted));

    let list =
        ops::lsp::lsp_completion(&host, "main", RequestId(2), doc.id, Pos::new(0, 6), None, ops::Channel::new(|_| {}))
            .await
            .unwrap();
    let listed = list.items.iter().find(|i| i.label == "listedEdit").expect("plugin completion item").clone();
    let item = list.items.into_iter().find(|i| i.label == "selectByKey").expect("plugin completion item");
    let resolved = ops::lsp::lsp_resolve_completion(&host, "main", doc.id, item).await.unwrap();
    assert_eq!(resolved.detail.as_deref(), Some("Resolved:token:selectByKey"));
    assert_eq!(resolved.documentation.as_ref().map(|m| m.value.as_str()), Some("SELECT * FROM users"));
    assert_eq!(resolved.additional_edits.len(), 1);
    assert_eq!(resolved.additional_edits[0].new_text, "// import\n");
    assert!(resolved.data.is_none());

    // 3. An answer with too many edits leaves the listed one in place.
    assert_eq!(listed.additional_edits.len(), 1);
    let resolved = ops::lsp::lsp_resolve_completion(&host, "main", doc.id, listed.clone()).await.unwrap();
    assert_eq!(resolved.additional_edits, listed.additional_edits);
}

/// Applying only part of an item's text or edits would damage the document.
#[test]
fn an_item_over_the_limits_is_left_out_and_its_late_edits_are_ignored() {
    let tmp = tempfile::tempdir().unwrap();
    let p = PluginHost::new(
        tmp.path().join("plugins"),
        Arc::new(|_: Option<&str>, _| {}),
        Limits { edit_soft: Duration::from_secs(3), edit_hard: Duration::from_secs(5), ..Default::default() },
    )
    .unwrap();
    p.install_from_dir(&fixture(), &Consent::all()).unwrap();
    let doc = ide_plugin::ProviderDocument {
        path: tmp.path().join("a.txt"),
        language: "text".into(),
        version: 1,
        text: "limits".into(),
    };
    let items = p.provide_completion(&doc, Pos::new(0, 6), None);
    let kept: Vec<_> =
        items.iter().map(|(_, i)| (i.label.as_str(), i.insert_text.len(), i.additional_edits.len())).collect();
    assert_eq!(kept, [("text-at-limit", 64 << 10, 0), ("edits-at-limit", 1, 100)]);

    let resolved_edits = |n: usize| {
        let item = items[0].1.clone();
        let item_ref = ide_plugin::PluginCompletionItemRef { item, data: Some(format!("resolve:{n}")) };
        let resolved = p.resolve_completion_item(&items[0].0, &doc, item_ref, ide_plugin::Invocation::default());
        resolved.unwrap().additional_edits.len()
    };
    assert_eq!(resolved_edits(100), 100);
    assert_eq!(resolved_edits(101), 0);
}
