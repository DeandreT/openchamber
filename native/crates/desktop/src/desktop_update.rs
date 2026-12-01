//! Manual package discovery belongs to the window that started the local server.

use gpui_kit::component::{
    WindowExt,
    button::Button,
    notification::{Notification, NotificationDelivery},
};
use gpui_kit::{
    Context, InteractiveElement, ParentElement, Role, SharedString, StatefulInteractiveElement,
    Styled, Window, div, px,
};
use openchamber_native_transport::{error::TransportError, native_deb_update::NativeDebUpdate};
use tokio::sync::watch;

use crate::locale;
use crate::managed_host_lifecycle::HostState;
use crate::managed_host_link::CheckRefusal;
use crate::workspace::Workspace;

#[derive(Debug)]
pub(crate) struct DesktopUpdate {
    owner: watch::Receiver<HostState>,
    version: Option<String>,
}

impl DesktopUpdate {
    pub(crate) fn is_current(&self) -> bool {
        matches!(self.owner.has_changed(), Ok(false))
    }

    fn show(notification: Notification, window: &mut Window, cx: &mut Context<Workspace>) {
        window.push_notification(
            notification
                .id::<Self>()
                .delivery(NotificationDelivery::InApp),
            cx,
        );
    }
}

impl Workspace {
    pub(crate) fn check_desktop_update(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(view), Some(connection)) = (&mut self.managed_host, &self.connection) else {
            let text = locale::strings(cx).get("sessions.sidebar.updateCheck.localRequired");
            DesktopUpdate::show(Notification::info(text), window, cx);
            return;
        };

        let workspace = cx.weak_entity();
        let mut opening_window = window.to_async(cx);
        // The connection supplies the executor only. The link chooses the server.
        let check = view
            .link
            .check_for_updates(&connection.network, move |result| {
                let _ = opening_window.update(|window, cx| {
                    let _ = workspace.update(cx, |this, cx| {
                        this.finish_desktop_update(result, window, cx)
                    });
                });
            });
        let check = match check {
            Ok(check) => check,
            Err(CheckRefusal::Pending) => return,
            Err(CheckRefusal::NoReadyHost) => {
                let reason =
                    locale::strings(cx).get("onboarding.desktopRecovery.localUnavailable.title");
                self.desktop_update_failed(reason, window, cx);
                return;
            }
        };
        if view
            .update
            .as_ref()
            .is_none_or(|update| !update.is_current())
        {
            view.update = Some(DesktopUpdate {
                owner: view.link.subscribe(),
                version: None,
            });
        }
        let message = locale::strings(cx).get("header.services.remoteUpdate.checking");
        DesktopUpdate::show(Notification::info(message).autohide(false), window, cx);
        cx.spawn(async move |_, _| check.await).detach();
        cx.notify();
    }

    fn finish_desktop_update(
        &mut self,
        result: Result<NativeDebUpdate, TransportError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(update) = self
            .managed_host
            .as_mut()
            .and_then(|view| view.update.as_mut())
            .filter(|update| update.is_current())
        else {
            return;
        };
        let strings = locale::strings(cx);
        match result {
            Ok(result) => {
                update.version = result.offer.map(|offer| offer.version);
                if update.version.is_some() {
                    window.remove_notification::<DesktopUpdate>(cx);
                } else {
                    let message = strings.get("sessions.sidebar.updateCheck.latestVersion");
                    DesktopUpdate::show(Notification::success(message), window, cx);
                }
            }
            Err(error) => {
                let reason = match error {
                    TransportError::Http { status } => format!("HTTP {status}").into(),
                    TransportError::Unreachable(_) => {
                        strings.get("mobile.connect.error.unreachable")
                    }
                    TransportError::TimedOut => {
                        strings.get("sessions.sidebar.updateCheck.timedOut")
                    }
                    TransportError::AuthenticationRequired => {
                        strings.get("desktopHostSwitcher.status.authRequired")
                    }
                    _ => strings.get("sessionAuth.error.unexpectedResponse"),
                };
                self.desktop_update_failed(reason, window, cx);
            }
        }
        cx.notify();
    }

    fn desktop_update_failed(
        &self,
        reason: SharedString,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let workspace = cx.weak_entity();
        let title = locale::strings(cx).get("sessions.sidebar.updateCheck.errorTitle");
        DesktopUpdate::show(
            Notification::error(reason)
                .title(title)
                .action(move |_, _, cx| {
                    let workspace = workspace.clone();
                    Button::new("desktop-update-retry")
                        .accessibility_id("desktop-update-retry")
                        .label(locale::strings(cx).get("desktopHostSwitcher.actions.retry"))
                        .on_click(move |_, window, cx| {
                            let _ = workspace
                                .update(cx, |this, cx| this.check_desktop_update(window, cx));
                        })
                }),
            window,
            cx,
        );
    }

    pub(crate) fn desktop_update_version(&self) -> Option<&str> {
        self.managed_host
            .as_ref()?
            .update
            .as_ref()
            .filter(|update| update.is_current())?
            .version
            .as_deref()
    }

    pub(crate) fn open_desktop_update(&self, window: &mut Window, cx: &mut Context<Self>) {
        if self.desktop_update_version().is_none() {
            return;
        }
        let workspace = cx.weak_entity();
        window.open_dialog(cx, move |dialog, _, cx| {
            let strings = locale::strings(cx);
            let owner = workspace.upgrade();
            let version = owner
                .as_ref()
                .and_then(|owner| owner.read(cx).desktop_update_version());
            let (title, text) = match version {
                Some(version) => (
                    strings.get("updateDialog.header.updateAvailable"),
                    strings.format("updateDialog.desktopHostInstall", &[("version", version)]),
                ),
                None => (
                    crate::app_menu::label(strings.locale(), "checkForUpdates"),
                    strings.get("settings.openchamber.about.state.unknown"),
                ),
            };
            dialog.w(px(400.0)).title(title).child(
                div()
                    .id("desktop-update-detail")
                    .accessibility_id("desktop-update-detail")
                    .role(Role::Paragraph)
                    .aria_label(text.clone())
                    .child(text),
            )
        });
    }
}
