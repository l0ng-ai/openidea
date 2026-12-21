use openidea_plugin::ime;
use openidea_plugin::mock::MockHost;
use openidea_plugin::{CallContext, CapabilityGrant, DisclosureState, Error, GuardAttestation, SurfaceId};

fn surface() -> SurfaceId {
    SurfaceId {
        path: "/work/a.txt".into(),
        editor_id: Some("ed-1".into()),
        window_id: Some("main".into()),
        view_id: Some("view-1".into()),
    }
}

#[test]
fn ime_calls_need_ime_host_grant() {
    let _mock = MockHost::install().with_capabilities(&[]);
    assert_eq!(ime::capability_grants(), Err(Error::Denied("ime.host".into())));
    assert_eq!(ime::disclosure_state("ime.host"), Err(Error::Denied("ime.host".into())));
    assert_eq!(ime::request_disclosure("ime.host"), Err(Error::Denied("ime.host".into())));
    assert_eq!(ime::call_context(), Err(Error::Denied("ime.host".into())));
    assert_eq!(ime::attest_focus(None), Err(Error::Denied("ime.host".into())));
}

#[test]
fn capability_grants_disclosure_and_call_context_return_mock_host_truth() {
    let mock = MockHost::install().with_capabilities(&["ime.host"]);
    mock.set_capability_grants(vec![CapabilityGrant {
        capability: "ime.host".into(),
        declared: true,
        required: false,
        optional: true,
        granted: true,
        consent: "granted".into(),
        disclosure_acknowledged: false,
        disclosure_version: None,
        reason: None,
    }]);
    let grants = ime::capability_grants().unwrap();
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0].capability, "ime.host");
    assert_eq!(grants[0].consent, "granted");

    let state = ime::disclosure_state("app_level_guard").unwrap();
    assert!(state.required);
    assert!(!state.acknowledged);
    assert_eq!(state.version, "2026-12-20.1");
    assert!(state.text.unwrap().contains("App-level"));
    assert!(matches!(ime::disclosure_state("bogus"), Err(Error::Invalid(m)) if m.contains("unknown disclosure kind")));

    mock.set_disclosure_state(DisclosureState {
        kind: "ime.host".into(),
        required: true,
        acknowledged: true,
        version: "2026-12-20.1".into(),
        text: Some("Host-owned text".into()),
    });
    let requested = ime::request_disclosure("ime.host").unwrap();
    assert!(requested.acknowledged);
    assert_eq!(mock.ime_requested_disclosures(), vec!["ime.host"]);

    mock.set_call_context(CallContext {
        seq: 7,
        focus_epoch: 2,
        context_epoch: Some("ctx-mock".into()),
        activation_reason: "activated".into(),
        surface: Some(surface()),
        workspace_root: Some("/work".into()),
        project_trusted: false,
    });
    let context = ime::call_context().unwrap();
    assert_eq!(context.seq, 7);
    assert_eq!(context.focus_epoch, 2);
    assert_eq!(context.surface.as_ref().unwrap().editor_id.as_deref(), Some("ed-1"));
    assert!(!context.project_trusted);
}

#[test]
fn attest_focus_is_honest_and_validates_expected_surface() {
    let mock = MockHost::install().with_capabilities(&["ime.host"]);
    assert_eq!(ime::attest_focus(None), Err(Error::Failed("host_attestation_unavailable".into())));
    mock.set_guard_attestation(Ok(GuardAttestation {
        level: "window".into(),
        provenance: "host_attested".into(),
        mechanism: "host-editor-window-surface".into(),
        issuer: "openidea-host".into(),
        seq: 9,
        focus_epoch: 3,
        context_epoch: Some("ctx-mock".into()),
        surface: Some(surface()),
        app_id: None,
        window_id: Some("main".into()),
        verification: "editor-surface".into(),
    }));
    let expected =
        SurfaceId { path: "/work/a.txt".into(), editor_id: Some("ed-1".into()), window_id: None, view_id: None };
    let got = ime::attest_focus(Some(&expected)).unwrap();
    assert_eq!(got.provenance, "host_attested");
    assert_eq!(got.level, "window");
    assert_eq!(got.seq, 9);
    let wrong = SurfaceId { path: "/work/b.txt".into(), ..Default::default() };
    assert_eq!(ime::attest_focus(Some(&wrong)), Err(Error::Stale));
    let empty = SurfaceId::default();
    assert!(matches!(ime::attest_focus(Some(&empty)), Err(Error::Invalid(_))));
}
