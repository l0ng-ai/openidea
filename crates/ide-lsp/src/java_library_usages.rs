//! Usages in dependencies for java-analyzer. The server searches the classes of the class
//! path itself (`java-analyzer/findUsages` with `scope: "all"`) and says so in its
//! capabilities; the IDE only asks, and merges the answer with the project's.

use crate::{DocSnap, LONG_TIMEOUT, LspManager, Target};
use ide_core::{CancellationToken, IdeError, IdeResult, Location, Pos};
use lsp_types as lsp;
use serde::Deserialize;
use serde_json::Value;

use crate::scope::Widened;
use crate::types::ReferencesIncomplete;

const FIND_USAGES: &str = "java-analyzer/findUsages";
/// Declared in `capabilities.experimental` by servers whose `scope: "all"` covers the
/// dependencies, not only the library sources that are open.
const FIND_USAGES_IN_LIBRARIES: &str = "java-analyzer/findUsagesInLibraries";

/// Whether `t` can search the dependencies for usages.
pub(crate) fn supported(t: &Target) -> bool {
    t.caps().raw["experimental"][FIND_USAGES_IN_LIBRARIES] == true
}

#[derive(Deserialize)]
struct Usages {
    usages: Vec<Usage>,
    /// `false`: the server left some library classes out.
    complete: bool,
}

#[derive(Deserialize)]
struct Usage {
    location: lsp::Location,
}

impl LspManager {
    /// Adds to `found` the usages the server finds in the dependencies. A failure keeps
    /// `found`, marked incomplete.
    pub(crate) async fn with_library_usages(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        include_declaration: bool,
        cancel: &CancellationToken,
        mut found: Widened<Vec<Location>>,
    ) -> IdeResult<Widened<Vec<Location>>> {
        let mut params = snap.pos_params(t, pos);
        params["scope"] = "all".into();
        params["includeDeclaration"] = include_declaration.into();
        let answer: IdeResult<Option<Value>> = self.call(t, FIND_USAGES, params, Some(cancel), LONG_TIMEOUT).await;
        match answer.map(|answer| answer.and_then(|v| serde_json::from_value::<Usages>(v).ok())) {
            Ok(Some(answer)) => {
                let conv = self.conv(t.enc());
                found
                    .second
                    .get_or_insert_default()
                    .extend(answer.usages.iter().filter_map(|u| conv.location(&u.location)));
                if !answer.complete {
                    found.incomplete = found.incomplete.or(Some(ReferencesIncomplete::TooManyFiles));
                }
            }
            Ok(None) => {}
            Err(_) if cancel.is_cancelled() => return Err(IdeError::cancelled()),
            Err(e) => {
                tracing::warn!("{}: usages in libraries: {}", t.server.name, e.message);
                found.incomplete = found.incomplete.or(Some(ReferencesIncomplete::FilesSkipped));
            }
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::Usages;
    use serde_json::json;

    #[test]
    fn the_servers_answer_is_read() {
        let range = json!({ "start": { "line": 1, "character": 2 }, "end": { "line": 1, "character": 5 } });
        let answer: Usages = serde_json::from_value(json!({
            "usages": [{
                "location": { "uri": "file:///lib/MenuScreens.java", "range": range },
                "access": "read",
                "kind": "type",
                "declaration": false
            }],
            "complete": false
        }))
        .unwrap();
        assert_eq!(answer.usages.len(), 1);
        assert!(!answer.complete);
        assert_eq!(answer.usages[0].location.range.start.line, 1);
    }
}
