//! SSH authentication with the existing macOS Kerberos credentials, without delegation.

use super::{Client, denied};
use crate::target::Hop;
use ide_core::IdeResult;
use libgssapi::context::{ClientCtx, CtxFlags, SecurityContext};
use libgssapi::name::Name;
use libgssapi::oid::{GSS_MECH_KRB5, GSS_NT_HOSTBASED_SERVICE};
use russh::client::{AuthResult, Handle};
use russh::{GssapiAuthenticator, GssapiStep, MethodKind, MethodSet};

// RFC 4462 sends the full DER-encoded OID, including its tag and length.
const KERBEROS: &[u8] = b"\x06\x09\x2a\x86\x48\x86\xf7\x12\x01\x02\x02";

struct Kerberos {
    service: String,
    context: Option<ClientCtx>,
}

impl GssapiAuthenticator for Kerberos {
    type Error = Box<dyn std::error::Error + Send + Sync>;

    async fn gssapi_step(
        &mut self,
        selected_mechanism: Option<Vec<u8>>,
        input_token: Option<Vec<u8>>,
        mic_data: Vec<u8>,
    ) -> Result<GssapiStep, Self::Error> {
        let context = self.context.take();
        let service = std::mem::take(&mut self.service);
        // Getting a service ticket can block on a Kerberos server.
        let (context, step) = tokio::task::spawn_blocking(move || -> Result<_, Self::Error> {
            let flags = CtxFlags::GSS_C_MUTUAL_FLAG | CtxFlags::GSS_C_INTEG_FLAG;
            let mut context = match (context, selected_mechanism.as_deref(), input_token.as_deref()) {
                (None, Some(KERBEROS), None) => {
                    let name = Name::new(service.as_bytes(), Some(GSS_NT_HOSTBASED_SERVICE))?;
                    ClientCtx::new(None, name, flags, Some(GSS_MECH_KRB5))
                }
                (Some(context), None, Some(_)) => context,
                _ => return Err("unexpected SSH GSSAPI mechanism or token".into()),
            };
            let token = context.step(input_token.as_deref(), None)?.map(|buf| buf.to_vec());
            let step = if context.is_complete() {
                if !context.flags()?.contains(flags) {
                    return Err("Kerberos mutual authentication or integrity protection unavailable".into());
                }
                let mic = context.get_mic(&mic_data)?.to_vec();
                GssapiStep::Complete { token, mic: Some(mic) }
            } else {
                GssapiStep::Continue { token: token.ok_or("missing Kerberos token")? }
            };
            Ok((context, step))
        })
        .await??;
        self.context = Some(context);
        Ok(step)
    }
}

pub(super) async fn authenticate(
    handle: &mut Handle<Client>,
    hop: &Hop,
    methods: &MethodSet,
) -> IdeResult<Option<AuthResult>> {
    if !hop.gssapi_authentication || !methods.contains(&MethodKind::GssapiWithMic) {
        return Ok(None);
    }
    let mut kerberos = Kerberos { service: format!("host@{}", hop.host), context: None };
    let result = handle.authenticate_gssapi_with_mic(&hop.user, vec![KERBEROS.to_vec()], &mut kerberos).await;
    // If the local ticket lookup fails, use the original list of methods.
    // If the server rejects the credentials, use the methods in its latest reply.
    let (can_try_key, detail) = match result {
        Ok(AuthResult::Failure { remaining_methods, partial_success: false }) => {
            (remaining_methods.contains(&MethodKind::PublicKey), "server rejected Kerberos credentials")
        }
        Ok(auth) => return Ok(Some(auth)),
        Err(error) => {
            tracing::debug!("Kerberos authentication for {} failed: {error}", hop.label());
            (methods.contains(&MethodKind::PublicKey), "check or renew your Kerberos ticket")
        }
    };
    if can_try_key {
        return Ok(None);
    }
    Err(denied(format!("SSH authentication failed for {}: {detail}", hop.label())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_unoffered_mechanisms_and_out_of_order_tokens() {
        let mut kerberos = Kerberos { service: "host@example.org".into(), context: None };
        assert!(kerberos.gssapi_step(Some(vec![1]), None, vec![]).await.is_err());
        assert!(kerberos.gssapi_step(None, Some(vec![1]), vec![]).await.is_err());
    }
}
