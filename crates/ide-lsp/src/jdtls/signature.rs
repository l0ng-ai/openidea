//! Change Signature through jdtls' own requests: `java/getChangeSignatureInfo` reads the method at
//! a position, `java/getRefactorEdit` (`changeSignature`) checks the new signature and computes the
//! edit. The UI edits the signature and applies the edit itself.
use super::{COMMAND_TIMEOUT, SERVER};
use crate::caps::ServerCaps;
use crate::types::{
    MethodSignature, ProblemSeverity, RefactoringProblem, ServerRefactored, SignatureException, SignatureParameter,
};
use crate::{DocSnap, LspManager, Target, convert};
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, Pos};
use serde::Deserialize;
use serde_json::{Value, json};

const FEATURE: &str = "Change Signature";
/// java-analyzer's dialog-driven requests, advertised in `capabilities.experimental`.
const JAVA_INFO: &str = "java-analyzer/changeSignatureInfo";
const JAVA_EDIT: &str = "java-analyzer/changeSignature";

fn java_analyzer(caps: &ServerCaps) -> bool {
    caps.raw["experimental"][JAVA_INFO] == true && caps.raw["experimental"][JAVA_EDIT] == true
}

enum SignatureTarget {
    JavaAnalyzer(Target),
    Jdtls(Target),
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JavaInfo {
    #[serde(default)]
    is_constructor: bool,
    #[serde(default)]
    modifier: String,
    #[serde(default)]
    return_type: String,
    #[serde(default)]
    method_name: String,
    #[serde(default)]
    parameters: Vec<JavaParameter>,
    #[serde(default)]
    exceptions: Vec<String>,
}

#[derive(Deserialize)]
struct JavaParameter {
    name: String,
    #[serde(rename = "type")]
    ty: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JavaResult {
    edit: Option<lsp_types::WorkspaceEdit>,
    #[serde(default)]
    problems: Vec<JavaProblem>,
}

#[derive(Deserialize)]
struct JavaProblem {
    severity: JavaSeverity,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum JavaSeverity {
    Error,
    Warning,
}

fn java_signature(info: JavaInfo) -> MethodSignature {
    MethodSignature {
        method_identifier: String::new(),
        modifier: info.modifier,
        return_type: info.return_type,
        method_name: info.method_name,
        parameters: info
            .parameters
            .into_iter()
            .enumerate()
            .map(|(i, p)| SignatureParameter {
                type_name: p.ty,
                name: p.name,
                default_value: String::new(),
                original_index: i as i32,
            })
            .collect(),
        exceptions: info
            .exceptions
            .into_iter()
            .map(|ty| SignatureException { type_name: ty.clone(), type_handle_identifier: ty })
            .collect(),
        is_constructor: info.is_constructor,
        delegate_supported: false,
    }
}

fn java_result_of(
    answer: JavaResult,
    convert_edit: impl FnOnce(lsp_types::WorkspaceEdit) -> ide_core::WorkspaceEdit,
) -> ServerRefactored {
    let problems = answer
        .problems
        .into_iter()
        .map(|p| RefactoringProblem {
            severity: match p.severity {
                JavaSeverity::Error => ProblemSeverity::Error,
                JavaSeverity::Warning => ProblemSeverity::Warning,
            },
            message: p.message,
            location: None,
        })
        .collect();
    // java-analyzer is stateless: no confirmation token, the client applies what it got.
    ServerRefactored { problems, edit: answer.edit.map(convert_edit), confirmation: None }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    #[serde(flatten)]
    signature: Option<MethodSignature>,
    error_message: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RefactorEdit {
    edit: Option<lsp_types::WorkspaceEdit>,
    error_message: Option<String>,
    confirmation_token: Option<String>,
}

/// A `java/getRefactorEdit` or `java/move` answer as the result: an error message alone is fatal;
/// with a confirmation token it lists warnings to accept before the edit is computed.
pub(super) fn changed(
    answer: RefactorEdit,
    convert_edit: impl FnOnce(lsp_types::WorkspaceEdit) -> ide_core::WorkspaceEdit,
) -> ServerRefactored {
    let problem = |severity| {
        answer.error_message.as_deref().filter(|m| !m.trim().is_empty()).map(|message| RefactoringProblem {
            severity,
            message: message.trim().to_owned(),
            location: None,
        })
    };
    if let Some(token) = answer.confirmation_token {
        return ServerRefactored {
            problems: problem(ProblemSeverity::Warning).into_iter().collect(),
            edit: None,
            confirmation: Some(token),
        };
    }
    match answer.edit {
        Some(edit) if answer.error_message.is_none() => {
            ServerRefactored { problems: Vec::new(), edit: Some(convert_edit(edit)), confirmation: None }
        }
        _ => ServerRefactored {
            problems: problem(ProblemSeverity::Fatal).into_iter().collect(),
            edit: None,
            confirmation: None,
        },
    }
}

impl LspManager {
    pub(super) async fn jdtls_target(&self, doc: DocId, feature: &str) -> IdeResult<(DocSnap, Target)> {
        let (snap, targets) = self.doc_targets(doc, feature, |_| true).await?;
        let t = targets
            .into_iter()
            .find(|t| t.server.name == SERVER)
            .ok_or_else(|| IdeError::unavailable(format!("{feature} needs the Java language server (jdtls)")))?;
        Ok((snap, t))
    }

    async fn signature_target(&self, doc: DocId) -> IdeResult<(DocSnap, SignatureTarget)> {
        let (snap, targets) = self.doc_targets(doc, FEATURE, |_| true).await?;
        if let Some(t) = targets.iter().find(|t| java_analyzer(&t.caps())) {
            return Ok((snap, SignatureTarget::JavaAnalyzer(t.clone())));
        }
        if let Some(t) = targets.iter().find(|t| t.server.name == SERVER) {
            return Ok((snap, SignatureTarget::Jdtls(t.clone())));
        }
        // The analyzer has the in-place refactoring even when this version lacks the dialog pair;
        // don't tell the user that no language server is running.
        if targets.iter().any(|t| t.server.name == "java-analyzer") {
            return Err(IdeError::unavailable(
                "java-analyzer doesn't support the Change Signature dialog; edit the declaration and use Update usages to the new signature",
            ));
        }
        Err(IdeError::unavailable(format!("{FEATURE} needs the Java language server (jdtls)")))
    }

    pub(super) fn signature_context(snap: &DocSnap, t: &Target, pos: Pos) -> Value {
        let at = snap.position(t, pos);
        json!({
            "textDocument": { "uri": snap.uri },
            "range": { "start": at, "end": at },
            "context": { "diagnostics": [] },
        })
    }

    /// The signature of the method at `pos`; an invalid-input error says why it can't be changed.
    pub async fn change_signature_info(
        &self,
        doc: DocId,
        pos: Pos,
        cancel: CancellationToken,
    ) -> IdeResult<MethodSignature> {
        let (snap, target) = self.signature_target(doc).await?;
        match target {
            SignatureTarget::JavaAnalyzer(t) => {
                let params = json!({
                    "textDocument": { "uri": snap.uri },
                    "position": snap.position(&t, pos),
                });
                let info: Option<JavaInfo> = self.call(&t, JAVA_INFO, params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                info.map(java_signature)
                    .ok_or_else(|| IdeError::invalid("Caret should be on a method or constructor declaration"))
            }
            SignatureTarget::Jdtls(t) => {
                let params = Self::signature_context(&snap, &t, pos);
                let info: Option<Info> =
                    self.call(&t, "java/getChangeSignatureInfo", params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                match info {
                    Some(Info { error_message: Some(message), .. }) => Err(IdeError::invalid(message)),
                    Some(Info { signature: Some(signature), .. }) => Ok(signature),
                    _ => Err(IdeError::invalid("Caret should be on a method declaration")),
                }
            }
        }
    }

    /// Checks changing the method at `pos` to `signature` and computes the edit without applying it.
    /// `confirmation` accepts the warnings an earlier check returned with it.
    pub async fn change_signature(
        &self,
        doc: DocId,
        pos: Pos,
        signature: MethodSignature,
        delegate: bool,
        confirmation: Option<String>,
        cancel: CancellationToken,
    ) -> IdeResult<ServerRefactored> {
        let (snap, target) = self.signature_target(doc).await?;
        match target {
            SignatureTarget::JavaAnalyzer(t) => {
                let MethodSignature {
                    modifier, return_type, method_name, parameters, exceptions, is_constructor, ..
                } = signature;
                let params = json!({
                    "textDocument": { "uri": snap.uri },
                    "position": snap.position(&t, pos),
                    "isConstructor": is_constructor,
                    "modifier": modifier,
                    "returnType": return_type,
                    "methodName": method_name,
                    "parameters": parameters
                        .iter()
                        .map(|p| {
                            let mut value = json!({ "name": p.name, "type": p.type_name });
                            if p.original_index < 0 && !p.default_value.trim().is_empty() {
                                value["defaultValue"] = json!(p.default_value);
                            }
                            value
                        })
                        .collect::<Vec<_>>(),
                    "exceptions": exceptions.iter().map(|e| e.type_name.clone()).collect::<Vec<_>>(),
                });
                let answer: Option<JavaResult> =
                    self.call(&t, JAVA_EDIT, params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let answer = answer.unwrap_or_default();
                let conv = self.conv(t.enc());
                Ok(java_result_of(answer, |e| convert::workspace_edit(&conv, e)))
            }
            SignatureTarget::Jdtls(t) => {
                let MethodSignature {
                    method_identifier,
                    modifier,
                    return_type,
                    method_name,
                    parameters,
                    exceptions,
                    ..
                } = signature;
                let mut params = json!({
                    "command": "changeSignature",
                    "context": Self::signature_context(&snap, &t, pos),
                    "options": { "tabSize": 4, "insertSpaces": true },
                    "commandArguments": [
                        method_identifier, delegate, method_name, modifier, return_type, parameters, exceptions, false
                    ],
                });
                if let Some(token) = confirmation {
                    params["confirmationToken"] = json!(token);
                }
                let answer: Option<RefactorEdit> =
                    self.call(&t, "java/getRefactorEdit", params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let answer = answer.unwrap_or_default();
                let conv = self.conv(t.enc());
                Ok(changed(answer, |e| convert::workspace_edit(&conv, e)))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(v: Value) -> RefactorEdit {
        serde_json::from_value(v).unwrap()
    }
    fn no_edit(_: lsp_types::WorkspaceEdit) -> ide_core::WorkspaceEdit {
        ide_core::WorkspaceEdit::default()
    }

    #[test]
    fn reads_the_signature_or_why_there_is_none() {
        let info: Info = serde_json::from_value(json!({
            "methodIdentifier": "=p/src<p{A.java[A~m~I",
            "modifier": "public",
            "returnType": "void",
            "methodName": "m",
            "parameters": [{ "type": "int", "name": "a", "defaultValue": "null", "originalIndex": 0 }],
            "exceptions": [{ "type": "java.io.IOException", "typeHandleIdentifier": "=x" }],
            "errorMessage": null,
        }))
        .unwrap();
        let s = info.signature.unwrap();
        assert_eq!((s.method_name.as_str(), s.parameters[0].type_name.as_str()), ("m", "int"));
        assert_eq!(s.exceptions[0].type_name, "java.io.IOException");
        let refused: Info = serde_json::from_value(json!({ "errorMessage": "Cannot change signature." })).unwrap();
        assert!(refused.signature.is_none());
        assert_eq!(refused.error_message.as_deref(), Some("Cannot change signature."));
    }

    #[test]
    fn errors_are_fatal_and_tokens_ask_for_confirmation() {
        let fatal = changed(answer(json!({ "errorMessage": "Duplicate parameter name" })), no_edit);
        assert_eq!(fatal.problems[0].severity, ProblemSeverity::Fatal);
        assert!(fatal.edit.is_none() && fatal.confirmation.is_none());

        let warn = changed(answer(json!({ "errorMessage": "Overrides a method", "confirmationToken": "t1" })), no_edit);
        assert_eq!(warn.problems[0].severity, ProblemSeverity::Warning);
        assert_eq!(warn.confirmation.as_deref(), Some("t1"));

        let ok = changed(answer(json!({ "edit": { "changes": {} } })), no_edit);
        assert!(ok.problems.is_empty() && ok.edit.is_some());
    }
}

#[cfg(test)]
mod java_tests {
    use super::*;
    use crate::ErrorKind;

    #[test]
    fn reads_java_analysis_info_and_parameters() {
        let info: JavaInfo = serde_json::from_value(json!({
            "isConstructor": true,
            "modifier": "public",
            "returnType": "",
            "methodName": "Shape",
            "parameters": [
                { "name": "label", "type": "String" },
                { "name": "args", "type": "Object..." },
            ],
            "exceptions": ["java.io.IOException"],
        }))
        .unwrap();
        let signature = java_signature(info);
        assert!(signature.is_constructor);
        assert!(!signature.delegate_supported);
        assert_eq!(signature.return_type, "");
        assert_eq!(signature.parameters[1].type_name, "Object...");
        assert_eq!(signature.parameters[1].original_index, 1);
        assert_eq!(signature.exceptions[0].type_name, "java.io.IOException");
    }

    #[test]
    fn finds_the_pair_by_capability() {
        let both = ServerCaps::parse(json!({
            "experimental": {
                "java-analyzer/changeSignatureInfo": true,
                "java-analyzer/changeSignature": true,
            },
        }));
        let info_only = ServerCaps::parse(json!({
            "experimental": { "java-analyzer/changeSignatureInfo": true },
        }));
        let disabled = ServerCaps::parse(json!({
            "experimental": {
                "java-analyzer/changeSignatureInfo": true,
                "java-analyzer/changeSignature": false,
            },
        }));
        assert!(java_analyzer(&both));
        assert!(!java_analyzer(&info_only));
        assert!(!java_analyzer(&disabled));
        assert!(!java_analyzer(&ServerCaps::parse(json!({}))));
    }

    #[test]
    fn java_analysis_warnings_keep_the_edit() {
        let answer: JavaResult = serde_json::from_value(json!({
            "edit": { "changes": {} },
            "problems": [
                { "severity": "error", "message": "Cannot change this constructor" },
                { "severity": "warning", "message": "Review method references" },
            ],
        }))
        .unwrap();
        let result = java_result_of(answer, |_| ide_core::WorkspaceEdit::default());
        assert!(result.edit.is_some());
        assert!(result.confirmation.is_none());
        assert_eq!(result.problems[0].severity, ProblemSeverity::Error);
        assert_eq!(result.problems[1].severity, ProblemSeverity::Warning);
    }

    #[test]
    fn rejects_a_missing_java_info_as_invalid_input() {
        let info: Option<JavaInfo> = None;
        let err = info
            .map(java_signature)
            .ok_or_else(|| IdeError::invalid("Caret should be on a method or constructor declaration"))
            .unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
    }
}
