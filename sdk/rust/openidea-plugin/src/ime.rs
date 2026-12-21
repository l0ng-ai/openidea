//! Host IME integration queries (API 1.26): capability grants, disclosure
//! state, call context and host-attested focus. Every call needs `ime.host`;
//! without its grant the host returns [`Error::Denied`].
//!
//! On `wasm32-wasip2` these call the `ime` interface of the plugin world; on
//! other targets they call the installed [`crate::mock::MockHost`].

use crate::types::*;

#[cfg(target_arch = "wasm32")]
mod imp {
    use super::*;
    use crate::bindings::openidea::plugin as wit;

    fn error(e: wit::types::Error) -> Error {
        use wit::types::Error as E;
        match e {
            E::Denied(c) => Error::Denied(c),
            E::Stale => Error::Stale,
            E::NotFound(m) => Error::NotFound(m),
            E::Invalid(m) => Error::Invalid(m),
            E::Cancelled => Error::Cancelled,
            E::Failed(m) => Error::Failed(m),
        }
    }

    pub(crate) fn surface_from(s: wit::ime::SurfaceId) -> SurfaceId {
        SurfaceId { path: s.path, editor_id: s.editor_id, window_id: s.window_id, view_id: s.view_id }
    }

    pub(crate) fn surface_to(s: &SurfaceId) -> wit::ime::SurfaceId {
        wit::ime::SurfaceId {
            path: s.path.clone(),
            editor_id: s.editor_id.clone(),
            window_id: s.window_id.clone(),
            view_id: s.view_id.clone(),
        }
    }

    pub fn ime_capability_grants() -> Result<Vec<CapabilityGrant>, Error> {
        wit::ime::capability_grants()
            .map(|grants| {
                grants
                    .into_iter()
                    .map(|g| CapabilityGrant {
                        capability: g.capability,
                        declared: g.declared,
                        required: g.required,
                        optional: g.optional,
                        granted: g.granted,
                        consent: g.consent,
                        disclosure_acknowledged: g.disclosure_acknowledged,
                        disclosure_version: g.disclosure_version,
                        reason: g.reason,
                    })
                    .collect()
            })
            .map_err(error)
    }

    pub fn ime_disclosure_state(kind: &str) -> Result<DisclosureState, Error> {
        wit::ime::disclosure_state(kind)
            .map(|s| DisclosureState {
                kind: s.kind,
                required: s.required,
                acknowledged: s.acknowledged,
                version: s.version,
                text: s.text,
            })
            .map_err(error)
    }

    pub fn ime_request_disclosure(kind: &str) -> Result<DisclosureState, Error> {
        wit::ime::request_disclosure(kind)
            .map(|s| DisclosureState {
                kind: s.kind,
                required: s.required,
                acknowledged: s.acknowledged,
                version: s.version,
                text: s.text,
            })
            .map_err(error)
    }

    pub fn ime_call_context() -> Result<CallContext, Error> {
        wit::ime::call_context()
            .map(|c| CallContext {
                seq: c.seq,
                focus_epoch: c.focus_epoch,
                context_epoch: c.context_epoch,
                activation_reason: c.activation_reason,
                surface: c.surface.map(surface_from),
                workspace_root: c.workspace_root,
                project_trusted: c.project_trusted,
            })
            .map_err(error)
    }

    pub fn ime_attest_focus(expected: Option<&SurfaceId>) -> Result<GuardAttestation, Error> {
        let expected = expected.map(surface_to);
        wit::ime::attest_focus(expected.as_ref())
            .map(|a| GuardAttestation {
                level: a.level,
                provenance: a.provenance,
                mechanism: a.mechanism,
                issuer: a.issuer,
                seq: a.seq,
                focus_epoch: a.focus_epoch,
                context_epoch: a.context_epoch,
                surface: a.surface.map(surface_from),
                app_id: a.app_id,
                window_id: a.window_id,
                verification: a.verification,
            })
            .map_err(error)
    }
}

#[cfg(not(target_arch = "wasm32"))]
use crate::mock::current as imp;

/// The plugin's own declared capabilities and their host grant/consent state.
/// Needs `ime.host`.
pub fn capability_grants() -> Result<Vec<CapabilityGrant>, Error> {
    imp::ime_capability_grants()
}

/// Host disclosure state for `kind` (`app_level_guard`, `ime.host`,
/// `ime.host_control`). Needs `ime.host`.
pub fn disclosure_state(kind: &str) -> Result<DisclosureState, Error> {
    imp::ime_disclosure_state(kind)
}

/// Asks the host to show the disclosure UI for `kind` and returns the updated
/// state. Needs `ime.host`.
pub fn request_disclosure(kind: &str) -> Result<DisclosureState, Error> {
    imp::ime_request_disclosure(kind)
}

/// The invoking call's host context and project trust. Needs `ime.host`.
pub fn call_context() -> Result<CallContext, Error> {
    imp::ime_call_context()
}

/// Host-attested focus for the current surface. Needs `ime.host`; returns
/// `Err(Error::Failed("host_attestation_unavailable"))` when the host cannot
/// prove focus and `Err(Error::Stale)` when `expected` does not match.
pub fn attest_focus(expected: Option<&SurfaceId>) -> Result<GuardAttestation, Error> {
    imp::ime_attest_focus(expected)
}
