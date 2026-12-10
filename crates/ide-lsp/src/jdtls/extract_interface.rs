//! Extract Interface through java-analyzer's dialog-driven requests when the server advertises
//! them in `capabilities.experimental`, falling back to jdtls' `java/checkExtractInterfaceStatus`
//! and `java/getRefactorEdit` (`extractInterface`). The UI picks the name, package and members
//! and applies the edit.
use super::COMMAND_TIMEOUT;
use super::signature::{RefactorEdit, changed};
use crate::caps::ServerCaps;
use crate::text::DocText;
use crate::types::{ExtractInterfaceInfo, InterfaceMember, ProblemSeverity, RefactoringProblem, ServerRefactored};
use crate::{DocSnap, LspManager, Target, convert};
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, Pos};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;

const FEATURE: &str = "Extract Interface";
/// java-analyzer's dialog-driven requests, advertised in `capabilities.experimental`.
const JAVA_INFO: &str = "java-analyzer/extractInterfaceInfo";
const JAVA_EDIT: &str = "java-analyzer/extractInterface";

/// A server that advertises the extract-interface pair answers it without JDT internals.
fn java_analyzer(caps: &ServerCaps) -> bool {
    caps.raw["experimental"][JAVA_INFO] == true && caps.raw["experimental"][JAVA_EDIT] == true
}

enum ExtractTarget {
    JavaAnalyzer(Target),
    Jdtls(Target),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JavaInfo {
    /// Suggested interface name from java-analyzer (e.g. `Main` for `MainImpl`). Not used as
    /// `ExtractInterfaceInfo::class_name` because the dialog displays `className` as the source
    /// class and rejects entering an interface name equal to it.
    #[allow(dead_code)]
    #[serde(default)]
    interface_name: String,
    #[serde(default)]
    members: Vec<InterfaceMember>,
    #[serde(default)]
    packages: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JavaResult {
    edit: Option<lsp_types::WorkspaceEdit>,
    #[serde(default)]
    problems: Vec<JavaProblem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JavaProblem {
    severity: JavaSeverity,
    message: String,
}

#[derive(Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum JavaSeverity {
    Error,
    Warning,
}

/// jdtls packages are JSON-encoded destination objects; keep the same shape for the dialog.
fn java_packages(packages: Vec<String>) -> Vec<String> {
    packages
        .into_iter()
        .enumerate()
        .map(|(i, name)| {
            json!({
                "displayName": name,
                "isParentOfSelectedFile": i == 0,
            })
            .to_string()
        })
        .collect()
}

/// The dialog sends back the same JSON string it was given; recover the package name.
fn java_package(pkg: &Value) -> IdeResult<String> {
    if let Some(text) = pkg.as_str() {
        let value: Value = serde_json::from_str(text).map_err(|e| IdeError::invalid(e.to_string()))?;
        return value
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| IdeError::invalid("No package selected"));
    }
    pkg.get("displayName")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| IdeError::invalid("No package selected"))
}

/// Source class/enum/record name at `pos` (falling back to the file stem), since
/// `java-analyzer/extractInterfaceInfo` returns the suggested interface name rather than the
/// class name that the dialog shows and checks for collisions against.
fn class_name_at(text: &DocText, path: &Path, pos: Pos) -> String {
    if let Some(range) = text.word_range_at(pos) {
        let start = text.byte_offset(range.start);
        let end = text.byte_offset(range.end);
        let ident = &text.as_str()[start..end];
        let before = text.as_str()[..start].trim_end();
        let preceded_by_type_kw = ["class", "enum", "record"].iter().any(|kw| {
            before.strip_suffix(kw).is_some_and(|head| {
                head.chars().next_back().is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == '$'))
            })
        });
        if preceded_by_type_kw {
            return ident.to_owned();
        }
    }
    path.file_stem().and_then(|s| s.to_str()).unwrap_or_default().to_owned()
}

fn java_info_of(info: Option<JavaInfo>, class_name: String) -> IdeResult<ExtractInterfaceInfo> {
    let info = info.ok_or_else(|| {
        IdeError::invalid("Place the caret on the name of a top-level class, enum or record with public methods")
    })?;
    Ok(ExtractInterfaceInfo { class_name, members: info.members, packages: java_packages(info.packages) })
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
struct Status {
    #[serde(default)]
    members: Vec<InterfaceMember>,
    #[serde(default)]
    sub_type_name: String,
    #[serde(default)]
    destination_response: Destinations,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Destinations {
    #[serde(default)]
    destinations: Vec<Value>,
}

fn info_of(status: Option<Status>) -> IdeResult<ExtractInterfaceInfo> {
    let status = status
        .filter(|s| !s.sub_type_name.is_empty())
        .ok_or_else(|| IdeError::invalid("The file should declare a class"))?;
    Ok(ExtractInterfaceInfo {
        class_name: status.sub_type_name,
        members: status.members,
        packages: status.destination_response.destinations.iter().map(Value::to_string).collect(),
    })
}

impl LspManager {
    async fn extract_interface_target(&self, doc: DocId) -> IdeResult<(DocSnap, ExtractTarget)> {
        let (snap, targets) = self.doc_targets(doc, FEATURE, |_| true).await?;
        if let Some(t) = targets.iter().find(|t| java_analyzer(&t.caps())) {
            return Ok((snap, ExtractTarget::JavaAnalyzer(t.clone())));
        }
        let t = targets
            .into_iter()
            .find(|t| t.server.name == super::SERVER)
            .ok_or_else(|| IdeError::unavailable(format!("{FEATURE} needs the Java language server (jdtls)")))?;
        Ok((snap, ExtractTarget::Jdtls(t)))
    }

    /// The class of the file at `doc`, its members and the packages for the interface.
    pub async fn extract_interface_info(
        &self,
        doc: DocId,
        pos: Pos,
        cancel: CancellationToken,
    ) -> IdeResult<ExtractInterfaceInfo> {
        let (snap, target) = self.extract_interface_target(doc).await?;
        match target {
            ExtractTarget::JavaAnalyzer(t) => {
                let params = json!({
                    "textDocument": { "uri": snap.uri },
                    "position": snap.position(&t, pos),
                });
                let info: Option<JavaInfo> = self.call(&t, JAVA_INFO, params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                java_info_of(info, class_name_at(&snap.text, &snap.path, pos))
            }
            ExtractTarget::Jdtls(t) => {
                let params = Self::signature_context(&snap, &t, pos);
                let status: Option<Status> =
                    self.call(&t, "java/checkExtractInterfaceStatus", params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                info_of(status)
            }
        }
    }

    /// Checks extracting `members` into the interface `name` in `package` (a package from
    /// [`Self::extract_interface_info`]) and computes the edit without applying it.
    #[allow(clippy::too_many_arguments)]
    pub async fn extract_interface(
        &self,
        doc: DocId,
        pos: Pos,
        members: Vec<String>,
        name: String,
        package: Value,
        confirmation: Option<String>,
        cancel: CancellationToken,
    ) -> IdeResult<ServerRefactored> {
        let (snap, target) = self.extract_interface_target(doc).await?;
        match target {
            ExtractTarget::JavaAnalyzer(t) => {
                // The server defaults to the class's own package; sending it explicitly is optional.
                let mut params = json!({
                    "textDocument": { "uri": snap.uri },
                    "position": snap.position(&t, pos),
                    "name": name,
                    "members": members,
                });
                if let Ok(package) = java_package(&package) {
                    params["package"] = json!(package);
                }
                let answer: JavaResult = self.call(&t, JAVA_EDIT, params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let conv = self.conv(t.enc());
                Ok(java_result_of(answer, |e| convert::workspace_edit(&conv, e)))
            }
            ExtractTarget::Jdtls(t) => {
                let mut params = json!({
                    "command": "extractInterface",
                    "context": Self::signature_context(&snap, &t, pos),
                    "options": { "tabSize": 4, "insertSpaces": true },
                    "commandArguments": [members, name, package],
                });
                if let Some(token) = confirmation {
                    params["confirmationToken"] = json!(token);
                }
                let answer: Option<RefactorEdit> =
                    self.call(&t, "java/getRefactorEdit", params, Some(&cancel), COMMAND_TIMEOUT).await?;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                // jdtls answers nothing when its checks fail, and reports why in a message of its own.
                let Some(answer) = answer else {
                    return Ok(ServerRefactored {
                        problems: vec![RefactoringProblem {
                            severity: ProblemSeverity::Fatal,
                            message: "The interface could not be extracted".to_owned(),
                            location: None,
                        }],
                        edit: None,
                        confirmation: None,
                    });
                };
                let conv = self.conv(t.enc());
                Ok(changed(answer, |e| convert::workspace_edit(&conv, e)))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ErrorKind;

    #[test]
    fn reads_the_members_and_packages() {
        let status: Status = serde_json::from_value(json!({
            "members": [
                { "name": "area", "typeName": "double", "parameters": [], "handleIdentifier": "=p/src<a{Shape.java[Shape~area" },
                { "name": "UNIT", "typeName": "int", "handleIdentifier": "=p/src<a{Shape.java[Shape^UNIT" },
            ],
            "subTypeName": "Shape",
            "destinationResponse": { "destinations": [{ "displayName": "a", "isParentOfSelectedFile": true }] },
        }))
        .unwrap();
        let info = info_of(Some(status)).unwrap();
        assert_eq!(info.class_name, "Shape");
        assert_eq!(info.members[0].parameters.as_deref(), Some(&[][..]));
        assert_eq!(info.members[1].parameters, None);
        assert_eq!(serde_json::from_str::<Value>(&info.packages[0]).unwrap()["displayName"], "a");
        assert!(info_of(None).is_err());
    }

    #[test]
    fn finds_the_server_by_its_capability() {
        let both = ServerCaps::parse(json!({
            "experimental": { "java-analyzer/extractInterfaceInfo": true, "java-analyzer/extractInterface": true },
        }));
        let info_only = ServerCaps::parse(json!({
            "experimental": { "java-analyzer/extractInterfaceInfo": true },
        }));
        let edit_only = ServerCaps::parse(json!({
            "experimental": { "java-analyzer/extractInterface": true },
        }));
        let disabled = ServerCaps::parse(json!({
            "experimental": { "java-analyzer/extractInterfaceInfo": false, "java-analyzer/extractInterface": true },
        }));
        assert!(java_analyzer(&both));
        assert!(!java_analyzer(&info_only));
        assert!(!java_analyzer(&edit_only));
        assert!(!java_analyzer(&disabled));
        assert!(!java_analyzer(&ServerCaps::parse(json!({}))));
    }

    #[test]
    fn java_analysis_packages_round_trip_through_the_dialog() {
        let packages = java_packages(vec!["app".to_owned(), "".to_owned()]);
        assert_eq!(serde_json::from_str::<Value>(&packages[0]).unwrap()["displayName"], "app");
        assert_eq!(serde_json::from_str::<Value>(&packages[0]).unwrap()["isParentOfSelectedFile"], true);
        assert_eq!(serde_json::from_str::<Value>(&packages[1]).unwrap()["isParentOfSelectedFile"], false);
        assert_eq!(java_package(&json!(packages[0])).unwrap(), "app");
        assert_eq!(java_package(&json!(packages[1])).unwrap(), "");
        assert_eq!(java_package(&json!({ "displayName": "com.example" })).unwrap(), "com.example");
        assert!(java_package(&json!({})).is_err());
    }

    #[test]
    fn class_name_at_reads_type_declaration_or_file_stem() {
        let text = DocText::new(
            "package app;\n/* 😀 */ public class MainImpl {\n    public void hello() {}\n}\nclass Helper {}\npublic record Point(int x) {}\nenum Color { RED }\n",
        );
        let path = Path::new("/w/src/app/MainImpl.java");
        // Line 1: `/* 😀 */ public class MainImpl {` — 😀 is 2 UTF-16 units, so MainImpl starts at col 22.
        assert_eq!(class_name_at(&text, path, Pos::new(1, 22)), "MainImpl");
        assert_eq!(class_name_at(&text, path, Pos::new(1, 26)), "MainImpl");
        assert_eq!(class_name_at(&text, path, Pos::new(1, 30)), "MainImpl");
        // Caret on a method name falls back to the file stem.
        assert_eq!(class_name_at(&text, path, Pos::new(2, 16)), "MainImpl");
        // Non-public top-level class in the same file uses its own name.
        assert_eq!(class_name_at(&text, path, Pos::new(4, 7)), "Helper");
        assert_eq!(class_name_at(&text, path, Pos::new(5, 14)), "Point");
        assert_eq!(class_name_at(&text, path, Pos::new(6, 5)), "Color");
        // A keyword suffix like `subclass` is not treated as `class`.
        let fake = DocText::new("int subclass Foo;");
        assert_eq!(class_name_at(&fake, path, Pos::new(0, 14)), "MainImpl");
    }

    #[test]
    fn java_analysis_info_reads_handles_and_rejects_null() {
        let info: JavaInfo = serde_json::from_value(json!({
            "interfaceName": "Main",
            "members": [{
                "name": "hello",
                "typeName": "void",
                "parameters": [],
                "handleIdentifier": "hello()",
            }],
            "packages": ["app"],
        }))
        .unwrap();
        let converted = java_info_of(Some(info), "MainImpl".to_owned()).unwrap();
        // `class_name` stays the source class name so the dialog lets the user name the interface `Main`.
        assert_eq!(converted.class_name, "MainImpl");
        assert_eq!(converted.members[0].handle_identifier, "hello()");
        assert_eq!(serde_json::from_str::<Value>(&converted.packages[0]).unwrap()["displayName"], "app");

        let err = java_info_of(None, "MainImpl".to_owned()).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
    }

    #[test]
    fn maps_java_analysis_problems_to_the_refactoring_ui() {
        let result: JavaResult = serde_json::from_value(json!({
            "edit": null,
            "problems": [
                { "severity": "error", "message": "Interface already exists" },
                { "severity": "warning", "message": "Package-private type referenced" },
            ],
        }))
        .unwrap();
        let mapped = java_result_of(result, |_| ide_core::WorkspaceEdit::default());
        assert!(mapped.edit.is_none());
        assert!(mapped.confirmation.is_none());
        assert_eq!(mapped.problems.len(), 2);
        assert_eq!(mapped.problems[0].severity, ProblemSeverity::Error);
        assert_eq!(mapped.problems[0].message, "Interface already exists");
        assert_eq!(mapped.problems[1].severity, ProblemSeverity::Warning);
        assert_eq!(mapped.problems[1].message, "Package-private type referenced");
    }
}
