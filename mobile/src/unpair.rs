//! A pending removal replaces the saved connection in the same atomic write. It
//! can only send a self-unpair message, never open a project or resume a session.
use super::{
    AppHandle, Computers, Duration, Emitter, Manager, PairedDesktop, PeerList, Phone, Reply, Servers, dial, failure,
};
use serde::Serialize;

pub(super) struct Pending {
    pub list: PeerList,
    pub peer: PairedDesktop,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Pending,
    Manual,
    Replaced,
}

impl Phone {
    pub(super) fn queue_unpair(&self, id: &str) -> Reply<Pending> {
        // Use the same precedence as phone_status and phone_connect.
        for list in [Servers, Computers] {
            let mut records = self.records(list)?;
            if let Some(peer) = records.iter_mut().find(|p| !p.pending_unpair && p.id() == id) {
                if list == Servers {
                    // Older builds could save the same endpoint in both lists. Don't
                    // reveal a second selectable copy when the server row disappears.
                    let mut desktops = self.records(Computers)?;
                    if desktops.iter().any(|d| d.id() == id) {
                        desktops.retain(|d| d.id() != id);
                        self.save_records(Computers, &desktops)?;
                    }
                }
                peer.pending_unpair = true;
                peer.device_name.clear();
                let pending = Pending { list, peer: peer.clone() };
                self.save_records(list, &records)?;
                return Ok(pending);
            }
        }
        Err(failure("notFound", "this device is not saved on this phone"))
    }
}

impl Pending {
    fn matches(&self, peer: &PairedDesktop) -> bool {
        peer.pending_unpair && peer.addr.id == self.peer.addr.id && peer.pairing_id == self.peer.pairing_id
    }

    /// Never hold the normal connection lock across a network operation.
    async fn deliver(&self, phone: &Phone) -> Reply<Option<Status>> {
        if !phone.records(self.list)?.iter().any(|p| self.matches(p)) {
            return Ok(None);
        }
        let endpoint = phone.endpoint().await?;
        let (link, _) = dial(endpoint, &self.peer.addr, true).await?;
        let status = match ide_pair::unpair(link, &self.peer.pairing_id).await {
            Ok(true) => None,
            Ok(false) => Some(Status::Replaced),
            Err(ide_pair::PairError::Refused(_)) => Some(Status::Manual),
            Err(e) => return Err(failure("unavailable", e)),
        };
        let _one = phone.connecting.lock().await;
        let mut records = phone.records(self.list)?;
        let Some(index) = records.iter().position(|p| self.matches(p)) else { return Ok(None) };
        records.remove(index);
        phone.save_records(self.list, &records)?;
        Ok(status)
    }

    fn notify(&self, app: &AppHandle, status: Status) {
        let event = serde_json::json!({ "status": status, "name": self.peer.name, "server": self.list == Servers });
        if let Err(e) = app.emit("phone://unpair", event) {
            eprintln!("Cannot report unpairing status: {e}");
        }
    }

    pub(super) fn start(self, app: AppHandle, mut announce: bool) {
        tauri::async_runtime::spawn(async move {
            let phone = app.state::<Phone>();
            let mut delay = Duration::from_secs(5);
            loop {
                let attempt = tokio::time::timeout(Duration::from_secs(15), self.deliver(&phone));
                tokio::pin!(attempt);
                let result = tokio::select! {
                    result = &mut attempt => result,
                    _ = tokio::time::sleep(Duration::from_secs(1)), if announce => {
                        self.notify(&app, Status::Pending);
                        announce = false;
                        attempt.await
                    }
                };
                match result {
                    Ok(Ok(status)) => {
                        if let Some(status) = status {
                            self.notify(&app, status);
                        }
                        return;
                    }
                    Ok(Err(e)) if e.kind == "io" => eprintln!("Cannot update pending unpairing: {}", e.message),
                    _ => {}
                }
                if announce {
                    self.notify(&app, Status::Pending);
                    announce = false;
                }
                tokio::select! {
                    _ = phone.retry_unpair.notified() => {}
                    _ = tokio::time::sleep(delay) => {}
                }
                delay = (delay * 2).min(Duration::from_secs(300));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_pair::{Device, DeviceStore, Listener, PeerRole, bind_local};
    use std::sync::Arc;

    #[tokio::test]
    async fn a_pending_desktop_unpair_survives_restart_without_touching_a_direct_grant() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let endpoint = bind_local(false).await;
        let host = bind_local(true).await;
        let device = Device::new(endpoint.id().to_string(), "Work Phone".into(), PeerRole::Mobile);
        let mut computer = PairedDesktop::new("Laptop".into(), host.addr());
        computer.pairing_id.clone_from(&device.pairing_id);
        phone.remember_desktop(computer.clone()).unwrap();
        let server = PairedDesktop::new("Build".into(), bind_local(true).await.addr());
        phone.remember_allowed_host(server.clone()).unwrap();
        phone.queue_unpair(&computer.id()).unwrap();
        drop(phone);

        let restored = Phone::new(dir.path());
        assert_eq!(restored.saved(Computers).unwrap().count(), 0);
        let peer = restored.records(Computers).unwrap().pop().unwrap();
        let request = Pending { list: Computers, peer };
        restored.endpoint.set(endpoint).unwrap();
        let listener = Listener::start(
            host,
            DeviceStore::load(dir.path().join("devices.json")),
            "Laptop".into(),
            Arc::new(|_| panic!("unpair must not open an RPC session")),
            Arc::new(|| {}),
        );
        listener.allow(device).unwrap();
        assert!(request.deliver(&restored).await.unwrap().is_none());
        assert!(listener.devices().is_empty());
        assert!(restored.records(Computers).unwrap().is_empty());
        assert_eq!(restored.saved(Servers).unwrap().next().unwrap().id(), server.id());
    }

    #[tokio::test]
    async fn re_pairing_or_granting_again_cancels_an_offline_removal_before_dialing() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let mut host = PairedDesktop::new("Lab".into(), bind_local(true).await.addr());
        phone.remember_desktop(host.clone()).unwrap();
        phone.remember_allowed_host(host.clone()).unwrap();
        let request = phone.queue_unpair(&host.id()).unwrap();
        assert!(request.list == Servers);
        assert_eq!(phone.saved(Computers).unwrap().count(), 0);
        assert_eq!(phone.saved(Servers).unwrap().count(), 0);
        host.pairing_id = "replacement".into();
        phone.remember_paired_host(host.clone()).unwrap();
        assert!(request.deliver(&phone).await.unwrap().is_none());
        assert!(phone.endpoint.get().is_none());
        assert_eq!(phone.saved(Servers).unwrap().next().unwrap().pairing_id, host.pairing_id);
    }

    #[test]
    fn a_failed_queue_write_keeps_the_original_connection_visible() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::new(dir.path());
        let addr = iroh::EndpointAddr::new(iroh::SecretKey::generate().public());
        let id = addr.id.to_string();
        phone.remember_desktop(PairedDesktop::new("Laptop".into(), addr)).unwrap();
        std::fs::create_dir(phone.desktops_file.with_extension("tmp")).unwrap();
        assert!(phone.queue_unpair(&id).is_err());
        assert_eq!(phone.saved(Computers).unwrap().next().unwrap().id(), id);
    }
}
