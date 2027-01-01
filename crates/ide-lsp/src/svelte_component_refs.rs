//! A Svelte component's usages in other files (VS Code's Svelte: Find Component References):
//! svelte-language-server's `$/getComponentReferences`, which lists the imports binding the
//! component, its opening tags in templates and its references in scripts.

use crate::{DocSnap, LspManager, svelte};
use ide_core::{CancellationToken, IdeError, IdeResult, Location};
use lsp_types as lsp;
use serde_json::json;

const METHOD: &str = "$/getComponentReferences";

impl LspManager {
    /// Unavailable when svelte-language-server does not serve the document either.
    pub(crate) async fn svelte_component_references(
        &self,
        snap: &DocSnap,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<Location>> {
        let servers: Vec<_> = snap.servers.iter().filter(|s| s.name == svelte::SERVER).cloned().collect();
        let Some(t) = self.ready_targets(&servers, |_| true).await.into_iter().next() else {
            return Err(IdeError::unavailable("No language server finds file references"));
        };
        // The server's handler takes the bare URI, which JSON-RPC sends as by-position params.
        let found: Option<Vec<lsp::Location>> =
            self.call(&t, METHOD, json!([snap.uri]), Some(cancel), crate::LONG_TIMEOUT).await?;
        let conv = self.conv(t.enc());
        Ok(found.unwrap_or_default().iter().filter_map(|l| conv.location(l)).collect())
    }
}
