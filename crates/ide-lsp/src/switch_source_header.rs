//! Switch Header/Source for C, C++ and Objective-C through clangd's
//! `textDocument/switchSourceHeader` extension. The editor falls back to a file with the
//! same name when clangd does not serve the document or finds nothing.

use crate::{DEFAULT_TIMEOUT, LspManager, uri};
use ide_core::{CancellationToken, DocId, IdeResult};
use serde_json::Value;
use std::path::PathBuf;

const SERVER: &str = "clangd";
const METHOD: &str = "textDocument/switchSourceHeader";

impl LspManager {
    /// clangd's header for the document's source file, or source for its header; `None`
    /// when clangd finds none or does not serve the document.
    pub async fn switch_source_header(&self, doc: DocId, cancel: CancellationToken) -> IdeResult<Option<PathBuf>> {
        let snap = self.snapshot(doc)?;
        let clangd: Vec<_> = snap.servers.iter().filter(|s| s.name == SERVER).cloned().collect();
        let Some(t) = self.ready_targets(&clangd, |_| true).await.into_iter().next() else { return Ok(None) };
        let found: Value = self.call(&t, METHOD, snap.ident(), Some(&cancel), DEFAULT_TIMEOUT).await?;
        Ok(found.as_str().and_then(uri::uri_to_path))
    }
}
