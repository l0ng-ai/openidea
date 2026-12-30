//! [`ClassRedefiner`] over `openidea.jvm.redefine` of the JVM inspector bundle that runs inside
//! jdtls (`java/jvm-inspect`).

use super::jvm_inspect::{command_error, decode, target_json};
use crate::LspManager;
use ide_jvm_inspect::{ClassRedefiner, InspectError, InspectFuture, RedefinedClasses, VmTarget};
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::timeout;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

pub struct JdtClassRedefiner {
    lsp: Arc<LspManager>,
    /// A path inside the module whose jdtls runs the debug session.
    server: PathBuf,
}

impl JdtClassRedefiner {
    pub fn new(lsp: Arc<LspManager>, server: PathBuf) -> Self {
        Self { lsp, server }
    }
}

#[derive(Deserialize)]
struct Reply {
    classes: Vec<String>,
    error: Option<String>,
}

impl ClassRedefiner for JdtClassRedefiner {
    fn redefine<'a>(&'a self, target: &'a VmTarget, files: &'a [PathBuf]) -> InspectFuture<'a, RedefinedClasses> {
        Box::pin(async move {
            let files: Vec<_> = files.iter().map(|f| f.to_string_lossy()).collect();
            let arguments = vec![target_json(target), json!({ "files": files })];
            let reply =
                timeout(COMMAND_TIMEOUT, self.lsp.jdtls_command(&self.server, "openidea.jvm.redefine", arguments))
                    .await
                    .map_err(|_| InspectError::TimedOut)?
                    .map_err(command_error)?;
            let Reply { classes, error } = decode(reply)?;
            Ok(RedefinedClasses { classes, error })
        })
    }
}
