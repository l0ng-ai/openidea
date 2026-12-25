use openidea_plugin::{Position, RenamePolicyDecision, RenamePolicyProvider, providers::Document};

struct Policy;
impl RenamePolicyProvider for Policy {
    fn rename_veto(&mut self, doc: &Document, _: Position) -> RenamePolicyDecision {
        match doc.path.as_str() {
            "guarded" => RenamePolicyDecision::Rejected("protected".into()),
            "valid" => RenamePolicyDecision::Allowed,
            _ => RenamePolicyDecision::NotApplicable,
        }
    }

    fn validate_name(&mut self, _: &Document, _: Position, name: &str) -> Option<String> {
        (name.contains(' ')).then(|| "no spaces".into())
    }
}

#[test]
fn veto_and_validation_only_run_on_the_symbols_the_policy_covers() {
    let doc = |path: &str| Document { path: path.into(), language: "text".into(), text: "def a".into(), version: 1 };
    let mut policy = Policy;
    let at = Position::new(0, 4);
    assert_eq!(policy.check_rename(&doc("other"), at, Some("bad name")), RenamePolicyDecision::NotApplicable);
    assert_eq!(
        policy.check_rename(&doc("guarded"), at, Some("valid")),
        RenamePolicyDecision::Rejected("protected".into())
    );
    assert_eq!(policy.check_rename(&doc("valid"), at, None), RenamePolicyDecision::Allowed);
    assert_eq!(
        policy.check_rename(&doc("valid"), at, Some("bad name")),
        RenamePolicyDecision::Rejected("no spaces".into())
    );
    assert_eq!(policy.check_rename(&doc("valid"), at, Some("newname")), RenamePolicyDecision::Allowed);
}
