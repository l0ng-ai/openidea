//! Optional policy on indexed .idx symbols, without exporting the API 1.21 rename provider.
use openidea_plugin::providers::Document;
use openidea_plugin::{
    Error, Invocation, Plugin, Position, RenamePolicyDecision, RenamePolicyProvider, register_plugin,
};

#[derive(Default)]
struct Policy;

impl Plugin for Policy {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

impl RenamePolicyProvider for Policy {
    fn rename_veto(&mut self, doc: &Document, at: Position) -> RenamePolicyDecision {
        if at.character < 4
            || !doc.text.lines().nth(at.line as usize).is_some_and(|l| l.starts_with("def ") || l.starts_with("ref "))
        {
            return RenamePolicyDecision::NotApplicable;
        }
        if doc.path.ends_with("/guarded.idx") {
            return RenamePolicyDecision::Rejected("This generated alias cannot be renamed".into());
        }
        if doc.path.ends_with("/definition.idx") {
            RenamePolicyDecision::Allowed
        } else {
            RenamePolicyDecision::NotApplicable
        }
    }

    fn validate_name(&mut self, _: &Document, _: Position, name: &str) -> Option<String> {
        let valid = name
            .split('.')
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
        (!valid).then(|| "Use lowercase alias segments separated by dots".into())
    }
}

register_plugin!(Policy, rename_policy);
