//! The opening window's link to the local server owned by `main`.

use std::future::Future;
use std::sync::{Arc, atomic::AtomicBool};

use openchamber_native_transport::{
    client::ServerClient, credential::Credential, endpoint::Endpoint, error::TransportError,
    native_deb_update::NativeDebUpdate,
};
use tokio::sync::{oneshot, watch};

use crate::managed_host::ManagedHost;
use crate::managed_host_lifecycle::HostState;
use crate::network::Network;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CheckRefusal {
    Pending,
    NoReadyHost,
}

#[derive(Debug)]
pub(crate) struct ManagedLink {
    owner: watch::Receiver<HostState>,
    /// Dropping the sender cancels this window's read and invalidates its callback.
    pending_check: Option<oneshot::Sender<()>>,
    pub(crate) relaunch: Arc<AtomicBool>,
}

impl ManagedLink {
    pub(crate) fn new(host: &ManagedHost, relaunch: Arc<AtomicBool>) -> Self {
        Self {
            owner: host.subscribe(),
            pending_check: None,
            relaunch,
        }
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<HostState> {
        self.owner.clone()
    }

    /// Starts one manual read. Await the returned future on the window executor
    /// to run its callback. Dropping it cancels delivery and the network work.
    pub(crate) fn check_for_updates<F>(
        &mut self,
        network: &Network,
        complete: F,
    ) -> Result<impl Future<Output = ()> + use<F>, CheckRefusal>
    where
        F: FnOnce(Result<NativeDebUpdate, TransportError>),
    {
        if !self
            .owner
            .has_changed()
            .map_err(|_| CheckRefusal::NoReadyHost)?
            && self
                .pending_check
                .as_ref()
                .is_some_and(|tx| !tx.is_closed())
        {
            return Err(CheckRefusal::Pending);
        }
        let HostState::Ready { port } = *self.owner.borrow_and_update() else {
            return Err(CheckRefusal::NoReadyHost);
        };

        let (lifetime, mut closed) = oneshot::channel();
        self.pending_check = Some(lifetime);
        let mut owner = self.owner.clone();
        let read = network.run(async move {
            let result = tokio::select! {
                biased;
                _ = &mut closed => return None,
                _ = owner.changed() => return None,
                result = read_update(port) => result,
            };
            Some((result, owner, closed))
        });

        Ok(async move {
            // HTTP can finish before the window executor gets to this callback.
            if let Some(Some((result, owner, mut closed))) = read.await
                && matches!(closed.try_recv(), Err(oneshot::error::TryRecvError::Empty))
                && matches!(owner.has_changed(), Ok(false))
            {
                drop(closed);
                complete(result);
            }
        })
    }
}

async fn read_update(port: u16) -> Result<NativeDebUpdate, TransportError> {
    let endpoint = Endpoint::parse(&format!("http://127.0.0.1:{port}"))?;
    ServerClient::new(endpoint, Credential::None)?
        .native_deb_update()
        .await
}

#[cfg(test)]
#[path = "managed_update_tests.rs"]
mod tests;
