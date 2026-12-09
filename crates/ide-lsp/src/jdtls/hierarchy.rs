//! Pull Members Up / Push Members Down through the app-owned JDT extension
//! (`java/java-usages`), or through Phoxite's own requests when the document's
//! server advertises them (`crate::phoxite`). The server checks the move and computes the edit; the UI
//! shows its problems and applies the edit itself.
use super::COMMAND_TIMEOUT;
use crate::types::{
    HierarchyChoice, HierarchyMembers, HierarchyRefactored, HierarchyRefactoring, ProblemSeverity, RefactoringProblem,
};
use crate::{DocSnap, LspManager, Target, convert};
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, Pos};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

const MEMBERS: &str = "openidea.java.hierarchy.members";
const REFACTOR: &str = "openidea.java.hierarchy.refactor";
/// java-analyzer's dialog-driven pairs, advertised in `capabilities.experimental`.
const JAVA_PULL_INFO: &str = "java-analyzer/pullUpInfo";
const JAVA_PULL: &str = "java-analyzer/pullUp";
const JAVA_PUSH_INFO: &str = "java-analyzer/pushDownInfo";
const JAVA_PUSH: &str = "java-analyzer/pushDown";

fn java_analyzer(caps: &crate::caps::ServerCaps, kind: HierarchyRefactoring) -> bool {
    let (info, edit) = match kind {
        HierarchyRefactoring::PullUp => (JAVA_PULL_INFO, JAVA_PULL),
        HierarchyRefactoring::PushDown => (JAVA_PUSH_INFO, JAVA_PUSH),
    };
    caps.raw["experimental"][info] == true && caps.raw["experimental"][edit] == true
}

#[derive(Default, Deserialize)]
struct JavaRefactored {
    #[serde(default)]
    problems: Vec<JavaProblem>,
    edit: Option<lsp_types::WorkspaceEdit>,
}

/// java-analyzer's problem shape: the location is an LSP location, converted to IDE
/// coordinates like the edit is.
#[derive(Deserialize)]
struct JavaProblem {
    severity: ProblemSeverity,
    message: String,
    #[serde(default)]
    location: Option<lsp_types::Location>,
}

/// The extension's answer: a result, or why the position can't be refactored.
#[derive(Deserialize)]
#[serde(untagged)]
enum Answer<T> {
    Refused { refused: String },
    Ok(T),
}

impl<T> Answer<T> {
    fn into_result(self) -> IdeResult<T> {
        match self {
            Answer::Refused { refused } => Err(IdeError::invalid(refused)),
            Answer::Ok(value) => Ok(value),
        }
    }
}

#[derive(Deserialize)]
struct Refactored {
    problems: Vec<RefactoringProblem>,
    edit: Option<lsp_types::WorkspaceEdit>,
}

fn feature(kind: HierarchyRefactoring) -> &'static str {
    match kind {
        HierarchyRefactoring::PullUp => "Pull Members Up",
        HierarchyRefactoring::PushDown => "Push Members Down",
    }
}

impl LspManager {
    async fn hierarchy_command<R: DeserializeOwned>(
        &self,
        doc: DocId,
        pos: Pos,
        kind: HierarchyRefactoring,
        command: &str,
        extra: &[Value],
        cancel: &CancellationToken,
    ) -> IdeResult<(R, DocSnap, Target)> {
        let (snap, mut targets) =
            self.doc_targets(doc, feature(kind), |c| c.commands().iter().any(|c| c == command)).await?;
        let t = targets.swap_remove(0);
        let at = snap.position(&t, pos);
        let mut arguments = vec![json!(snap.uri), json!(at.line), json!(at.character), json!(kind)];
        arguments.extend_from_slice(extra);
        let params = json!({ "command": command, "arguments": arguments });
        let answer: Answer<R> =
            self.call(&t, "workspace/executeCommand", params, Some(cancel), COMMAND_TIMEOUT).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        Ok((answer.into_result()?, snap, t))
    }

    /// The class at `pos` and its movable members; an invalid-input error says why there are none.
    pub async fn hierarchy_members(
        &self,
        doc: DocId,
        pos: Pos,
        kind: HierarchyRefactoring,
        cancel: CancellationToken,
    ) -> IdeResult<HierarchyMembers> {
        if let Some(target) = self.java_hierarchy_target(doc, kind).await {
            return self.java_hierarchy_members(&target, pos, kind, &cancel).await;
        }
        if let Some(phoxite) = self.phoxite_refactor_target(doc).await {
            return self.phoxite_hierarchy_members(&phoxite, pos, kind, &cancel).await;
        }
        let (members, _, _) = self.hierarchy_command(doc, pos, kind, MEMBERS, &[], &cancel).await?;
        Ok(members)
    }

    /// Checks moving `choices` (to `target`, for pull up) and computes the edit without applying it.
    pub async fn hierarchy_refactor(
        &self,
        doc: DocId,
        pos: Pos,
        kind: HierarchyRefactoring,
        target: Option<String>,
        choices: Vec<HierarchyChoice>,
        cancel: CancellationToken,
    ) -> IdeResult<HierarchyRefactored> {
        if let Some(java) = self.java_hierarchy_target(doc, kind).await {
            return self.java_hierarchy_refactor(&java, pos, kind, target, &choices, &cancel).await;
        }
        if let Some(phoxite) = self.phoxite_refactor_target(doc).await {
            return self.phoxite_hierarchy_refactor(&phoxite, pos, kind, target, &choices, &cancel).await;
        }
        let choices: Vec<Value> = choices.iter().map(|c| json!({ "id": c.id, "abstract": c.make_abstract })).collect();
        let (refactored, _, t): (Refactored, _, _) =
            self.hierarchy_command(doc, pos, kind, REFACTOR, &[json!(target), json!(choices)], &cancel).await?;
        let conv = self.conv(t.enc());
        Ok(HierarchyRefactored {
            problems: refactored.problems,
            edit: refactored.edit.map(|e| convert::workspace_edit(&conv, e)),
        })
    }
}

impl LspManager {
    /// The attached java-analyzer that advertises the pair for `kind`.
    async fn java_hierarchy_target(&self, doc: DocId, kind: HierarchyRefactoring) -> Option<(DocSnap, Target)> {
        let (snap, targets) = self.doc_targets(doc, feature(kind), |caps| java_analyzer(caps, kind)).await.ok()?;
        Some((snap, targets.into_iter().next()?))
    }

    pub(crate) async fn java_hierarchy_members(
        &self,
        (snap, target): &(DocSnap, Target),
        pos: Pos,
        kind: HierarchyRefactoring,
        cancel: &CancellationToken,
    ) -> IdeResult<HierarchyMembers> {
        let method = match kind {
            HierarchyRefactoring::PullUp => JAVA_PULL_INFO,
            HierarchyRefactoring::PushDown => JAVA_PUSH_INFO,
        };
        let params = json!({
            "textDocument": { "uri": snap.uri },
            "position": snap.position(target, pos),
        });
        let info: Option<HierarchyMembers> = self.call(target, method, params, Some(cancel), COMMAND_TIMEOUT).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        info.ok_or_else(|| IdeError::invalid("Place the caret in a class with movable members"))
    }

    pub(crate) async fn java_hierarchy_refactor(
        &self,
        (snap, target): &(DocSnap, Target),
        pos: Pos,
        kind: HierarchyRefactoring,
        destination: Option<String>,
        choices: &[HierarchyChoice],
        cancel: &CancellationToken,
    ) -> IdeResult<HierarchyRefactored> {
        let method = match kind {
            HierarchyRefactoring::PullUp => JAVA_PULL,
            HierarchyRefactoring::PushDown => JAVA_PUSH,
        };
        let params = json!({
            "textDocument": { "uri": snap.uri },
            "position": snap.position(target, pos),
            "target": destination,
            "members": choices,
        });
        let answer: Option<JavaRefactored> = self.call(target, method, params, Some(cancel), COMMAND_TIMEOUT).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let answer = answer.unwrap_or_default();
        let conv = self.conv(target.enc());
        let problems = answer
            .problems
            .into_iter()
            .map(|problem| RefactoringProblem {
                severity: problem.severity,
                message: problem.message,
                location: problem.location.as_ref().and_then(|loc| conv.location(loc)),
            })
            .collect();
        Ok(HierarchyRefactored { problems, edit: answer.edit.map(|edit| convert::workspace_edit(&conv, edit)) })
    }
}
