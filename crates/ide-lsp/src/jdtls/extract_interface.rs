//! Extract Interface through jdtls' own requests: `java/checkExtractInterfaceStatus` lists the
//! members of the file's class an interface can declare and the packages it can go to,
//! `java/getRefactorEdit` (`extractInterface`) creates the interface, makes the class implement
//! it and uses it where possible. The UI picks the name, package and members and applies the edit.
use super::COMMAND_TIMEOUT;
use super::signature::{RefactorEdit, changed};
use crate::caps::ServerCaps;
use crate::types::{ExtractInterfaceInfo, InterfaceMember, ProblemSeverity, RefactoringProblem, ServerRefactored};
use crate::{LspManager, convert};
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, Pos};
use serde::Deserialize;
use serde_json::{Value, json};

const FEATURE: &str = "Extract Interface";
/// java-analyzer's dialog-driven requests, advertised in `capabilities.experimental`.
/// The JSON pointer escapes the `/` in the method name.
const JAVA_INFO: &str = "java-analyzer/extractInterfaceInfo";
const JAVA_EDIT: &str = "java-analyzer/extractInterface";

/// A server that advertises the extract-interface pair answers it without JDT internals.
fn java_analyzer(caps: &ServerCaps) -> bool {
    caps.raw.pointer("/experimental/java-analyzer~1extractInterfaceInfo").and_then(Value::as_bool) == Some(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JavaInfo {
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
    /// The class of the file at `doc`, its members and the packages for the interface.
    pub async fn extract_interface_info(
        &self,
        doc: DocId,
        pos: Pos,
        cancel: CancellationToken,
    ) -> IdeResult<ExtractInterfaceInfo> {
        let snap = self.snapshot(doc)?;
        if let Some(t) = self.ready_targets(&snap.servers, java_analyzer).await.into_iter().next() {
            let params = json!({
                "textDocument": { "uri": snap.uri },
                "position": snap.position(&t, pos),
            });
            let info: JavaInfo = self.call(&t, JAVA_INFO, params, Some(&cancel), COMMAND_TIMEOUT).await?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            return Ok(ExtractInterfaceInfo {
                // The dialog's `className` is the suggested interface name on this path.
                class_name: info.interface_name,
                members: info.members,
                packages: java_packages(info.packages),
            });
        }
        let (snap, t) = self.jdtls_target(doc, FEATURE).await?;
        let params = Self::signature_context(&snap, &t, pos);
        let status: Option<Status> =
            self.call(&t, "java/checkExtractInterfaceStatus", params, Some(&cancel), COMMAND_TIMEOUT).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        info_of(status)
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
        let snap = self.snapshot(doc)?;
        if let Some(t) = self.ready_targets(&snap.servers, java_analyzer).await.into_iter().next() {
            // The server defaults to the class's own package; sending it explicitly is optional.
            let mut params = json!({
                "textDocument": { "uri": snap.uri },
                "position": snap.position(&t, pos),
                "name": name,
                "members": members,
            });
            if let Some(package) = java_package(&package).ok() {
                params["package"] = json!(package);
            }
            let answer: JavaResult = self.call(&t, JAVA_EDIT, params, Some(&cancel), COMMAND_TIMEOUT).await?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let problems = answer
                .problems
                .into_iter()
                .map(|p| RefactoringProblem {
                    severity: match p.severity {
                        JavaSeverity::Error => ProblemSeverity::Error,
                        JavaSeverity::Warning => ProblemSeverity::Warning,
                    },
                    message: p.message,
                })
                .collect();
            // java-analyzer is stateless: no confirmation token, the client applies what it got.
            let edit = match answer.edit {
                Some(edit) => Some(convert::workspace_edit(&self.conv(t.enc()), edit)),
                None => None,
            };
            return Ok(ServerRefactored { problems, edit, confirmation: None });
        }
        let (snap, t) = self.jdtls_target(doc, FEATURE).await?;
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
                }],
                edit: None,
                confirmation: None,
            });
        };
        let conv = self.conv(t.enc());
        Ok(changed(answer, |e| convert::workspace_edit(&conv, e)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let caps = ServerCaps::parse(json!({
            "experimental": { "java-analyzer/extractInterfaceInfo": true, "java-analyzer/extractInterface": true },
        }));
        assert!(java_analyzer(&caps));
        assert!(!java_analyzer(&ServerCaps::parse(json!({}))));
    }

    #[test]
    fn java_analysis_packages_round_trip_through_the_dialog() {
        let packages = java_packages(vec!["app".to_owned(), "".to_owned()]);
        assert_eq!(serde_json::from_str::<Value>(&packages[0]).unwrap()["displayName"], "app");
        assert_eq!(java_package(&json!(packages[0])).unwrap(), "app");
        assert_eq!(java_package(&json!(packages[1])).unwrap(), "");
        assert!(java_package(&json!({})).is_err());
    }

    #[test]
    fn java_analysis_info_reads_the_suggested_name_and_handles() {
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
        assert_eq!(info.interface_name, "Main");
        assert_eq!(info.members[0].handle_identifier, "hello()");
        assert_eq!(info.packages, ["app"]);
    }

    #[test]
    fn maps_java_analysis_problems_to_the_refactoring_ui() {
        let result: JavaResult = serde_json::from_value(json!({
            "edit": null,
            "problems": [{ "severity": "error", "message": "Interface already exists" }],
        }))
        .unwrap();
        assert!(result.edit.is_none());
        assert_eq!(result.problems.len(), 1);
        assert_eq!(result.problems[0].severity, JavaSeverity::Error);
    }
}
