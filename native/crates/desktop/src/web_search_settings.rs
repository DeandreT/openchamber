//! Settings → Web search (`WebSearchPage.tsx`, `useWebSearchStore.ts`): which
//! provider OpenCode's `websearch` tool uses, and each provider's key or
//! connection. The page opens on the mode and a card per provider; a card
//! opens the provider, where its key is added and it is chosen for search.
//!
//! The read is scoped to the server and the configuration directory; another
//! scope starts over and a failed read keeps a snapshot of the same scope. A
//! choice shows at once and goes back when its write fails, unless a newer
//! choice was made. Keys are typed into masked fields, sent only by Save and
//! never kept anywhere else: not in the page state, logs or accessible labels.
//! Enterprise mode, or a server whose policy is not known yet, takes no new
//! key; a saved one can still be removed. The server refuses the connection
//! too (`isProviderConnectRequest`).

use std::collections::{BTreeMap, HashMap};

use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Sizable, Size, WindowExt};
use gpui_kit::{
    Anchor, AnyElement, App, AppContext, Context, Entity, FocusHandle, FontWeight,
    InteractiveElement, IntoElement, ParentElement, Render, Role, ScrollAnchor, ScrollHandle,
    SharedString, StatefulInteractiveElement, Styled, Subscription, Task, TestSupportExt, Toggled,
    WeakEntity, Window, div, prelude::FluentBuilder, px,
};
use openchamber_native_transport::web_search::{
    ConnectMethod, Connection, KeyStatus, ProviderAccess, WebSearchProvider, WebSearchSelection,
    WebSearchSnapshot,
};

use crate::activation::on_activate;
use crate::baseline::CssTextExt;
use crate::chrome::glyph;
use crate::locale::{self, Direction};
use crate::logical::LogicalStyledExt;
use crate::network::{Network, NetworkTask};
use crate::settings_controls::{
    Load, ServerTarget, SettingsWrites, button, field_row, focus_handle, helper, load_failed,
    page_frame, same_target, section_with_info,
};
use crate::settings_navigation::Page;
use crate::theme::Palette;
use crate::workspace::Workspace;

const PROVIDER: usize = 0;
const PROVIDERS: usize = 1;

/// One provider as the page shows it.
#[derive(Clone)]
struct Entry {
    provider: WebSearchProvider,
    access: Option<ProviderAccess>,
    /// False for a plugin provider OpenCode offers only once connected.
    usable: bool,
}

fn entries(snapshot: &WebSearchSnapshot) -> Vec<Entry> {
    let access = |id: &str| {
        snapshot
            .accounts
            .as_ref()
            .and_then(|accounts| accounts.access.get(id).cloned())
    };
    let mut entries: Vec<Entry> = snapshot
        .providers
        .iter()
        .map(|provider| (provider, true))
        .chain(snapshot.accounts.iter().flat_map(|accounts| {
            accounts
                .connectable
                .iter()
                .map(|provider| (provider, false))
        }))
        .map(|(provider, usable)| Entry {
            access: access(&provider.id),
            provider: provider.clone(),
            usable,
        })
        .collect();
    entries.sort_by_key(|entry| entry.provider.name.to_lowercase());
    entries
}

/// The open provider's connection fields; the key field is masked.
struct KeyForm {
    provider_id: String,
    fields: Vec<(String, bool, Entity<InputState>)>,
    key: Option<Entity<InputState>>,
    busy: bool,
    _subscriptions: Vec<Subscription>,
}

impl KeyForm {
    fn connection(&self, cx: &App) -> Connection {
        Connection {
            key: self
                .key
                .as_ref()
                .map(|key| key.read(cx).value().trim().to_owned())
                .unwrap_or_default(),
            answer: self
                .fields
                .iter()
                .filter_map(|(key, _, input)| {
                    let value = input.read(cx).value().trim().to_owned();
                    (!value.is_empty()).then(|| (key.clone(), value))
                })
                .collect::<BTreeMap<_, _>>(),
        }
    }

    fn complete(&self, cx: &App) -> bool {
        let connection = self.connection(cx);
        (self.key.is_none() || !connection.key.is_empty())
            && self
                .fields
                .iter()
                .all(|(key, required, _)| !required || connection.answer.contains_key(key))
    }
}

pub(crate) struct WebSearchPage {
    owner: WeakEntity<Workspace>,
    network: Option<Network>,
    target: Option<ServerTarget>,
    directory: Option<String>,
    load: Load<WebSearchSnapshot>,
    open: Option<String>,
    form: Option<KeyForm>,
    writes: SettingsWrites,
    selection_revision: u64,
    selection_writes: usize,
    shown: bool,
    read_revision: u64,
    read: Option<Task<()>>,
    /// The last toast's text, kept for tests.
    notice: Option<SharedString>,
    scroll: ScrollHandle,
    anchors: [ScrollAnchor; 2],
    focus: HashMap<SharedString, FocusHandle>,
    _subscriptions: Vec<Subscription>,
}

impl WebSearchPage {
    pub(crate) fn new(owner: WeakEntity<Workspace>, cx: &mut Context<Self>) -> Self {
        let mut subscriptions = Vec::new();
        if let Some(workspace) = owner.upgrade() {
            subscriptions.push(cx.observe(&workspace, |this, _, cx| {
                let target = ServerTarget::capture(&this.owner, this.network.as_ref(), cx);
                let directory = this.current_directory(cx);
                if same_target(this.target.as_ref(), target.as_ref()) && this.directory == directory
                {
                    return;
                }
                if this.shown {
                    this.refresh(cx);
                } else {
                    this.retire();
                    this.target = None;
                    cx.notify();
                }
            }));
        }
        let scroll = ScrollHandle::new();
        Self {
            owner,
            network: Network::new().ok(),
            target: None,
            directory: None,
            load: Load::Loading,
            open: None,
            form: None,
            writes: SettingsWrites::default(),
            selection_revision: 0,
            selection_writes: 0,
            shown: false,
            read_revision: 0,
            read: None,
            notice: None,
            anchors: std::array::from_fn(|_| ScrollAnchor::for_handle(scroll.clone())),
            scroll,
            focus: HashMap::new(),
            _subscriptions: subscriptions,
        }
    }

    fn current_directory(&self, cx: &App) -> Option<String> {
        self.owner.upgrade()?.read(cx).config_directory()
    }

    pub(crate) fn set_shown(&mut self, shown: bool, cx: &mut Context<Self>) {
        let was_shown = std::mem::replace(&mut self.shown, shown);
        if shown && !was_shown {
            self.refresh(cx);
        }
    }

    fn retire(&mut self) {
        self.load = Load::Loading;
        self.open = None;
        self.form = None;
        self.read = None;
        self.selection_writes = 0;
    }

    /// Reads the page for the current server and directory.
    pub(crate) fn refresh(&mut self, cx: &mut Context<Self>) {
        let target = ServerTarget::capture(&self.owner, self.network.as_ref(), cx);
        let directory = self.current_directory(cx);
        if !same_target(self.target.as_ref(), target.as_ref()) || self.directory != directory {
            self.retire();
        }
        self.target = target.clone();
        self.directory = directory.clone();
        let Some(target) = target else {
            cx.notify();
            return;
        };
        if self.load == Load::Failed {
            self.load = Load::Loading;
        }
        self.read_revision += 1;
        let revision = self.read_revision;
        let selection_revision = self.selection_revision;
        let client = target.client.clone();
        let reading = NetworkTask::spawn_on(&target.network, async move {
            client.web_search(directory.as_deref()).await
        });
        self.read = Some(cx.spawn(async move |this, cx| {
            let result = reading.await;
            let _ = this.update(cx, |this, cx| {
                if this.read_revision != revision || !this.current(&target, cx) {
                    return;
                }
                this.read = None;
                match result {
                    Some(Ok(mut snapshot)) => {
                        // A choice made while the read was in flight wins.
                        if (this.selection_revision != selection_revision
                            || this.selection_writes > 0)
                            && let Some(current) = this.load.ready()
                        {
                            snapshot.selection = current.selection.clone();
                        }
                        this.load = Load::Ready(snapshot);
                        let open_exists = this.open.as_ref().is_none_or(|id| {
                            entries(this.load.ready().expect("ready"))
                                .iter()
                                .any(|entry| &entry.provider.id == id)
                        });
                        // A provider that went away closes its screen.
                        if !open_exists {
                            this.open = None;
                            this.form = None;
                        }
                    }
                    _ if this.load.ready().is_some() => {}
                    _ => this.load = Load::Failed,
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn current(&self, target: &ServerTarget, cx: &App) -> bool {
        same_target(self.target.as_ref(), Some(target))
            && same_target(
                ServerTarget::capture(&self.owner, self.network.as_ref(), cx).as_ref(),
                Some(target),
            )
            && self.directory == self.current_directory(cx)
    }

    /// Enterprise mode as this client knows it, from the machine, the
    /// server's policy or its routing state.
    fn enterprise(&self, cx: &App) -> (bool, bool) {
        self.owner.upgrade().map_or((true, true), |owner| {
            let workspace = owner.read(cx);
            let enterprise =
                workspace.enterprise.enterprise_mode() || workspace.send_catalog.routing_enterprise;
            (
                enterprise,
                enterprise || workspace.enterprise.withholds_public_requests(true),
            )
        })
    }

    fn toast(&mut self, text: SharedString, success: bool, window: &mut Window, cx: &mut App) {
        self.notice = Some(text.clone());
        window.push_notification(
            if success {
                Notification::success(text)
            } else {
                Notification::error(text)
            },
            cx,
        );
    }

    fn choose(
        &mut self,
        selection: WebSearchSelection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.writes.closing() {
            return;
        }
        let Some(target) = self.target.clone() else {
            return;
        };
        let Some(snapshot) = self.load.ready_mut() else {
            return;
        };
        // A project config's `websearch` wins over the file Settings writes.
        if snapshot.project_override.is_some() || snapshot.selection == selection {
            return;
        }
        let previous = std::mem::replace(&mut snapshot.selection, selection.clone());
        self.selection_revision += 1;
        self.selection_writes += 1;
        let revision = self.selection_revision;
        let client = target.client.clone();
        let (id, receipt) = self.writes.submit(&target, async move {
            client.save_web_search_selection(&selection).await
        });
        let completion = cx.spawn_in(window, async move |this, cx| {
            let saved = matches!(receipt.await, Ok(Ok(())));
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, cx) {
                    return;
                }
                this.selection_writes = this.selection_writes.saturating_sub(1);
                if !saved {
                    if this.selection_revision == revision
                        && let Some(snapshot) = this.load.ready_mut()
                    {
                        snapshot.selection = previous;
                    }
                    let text = locale::strings(cx).get("settings.webSearch.toast.saveFailed");
                    this.toast(text, false, window, cx);
                }
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    fn open_provider(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        self.open = id;
        self.form = None;
        self.scroll.set_offset(gpui_kit::point(px(0.0), px(0.0)));
        cx.notify();
    }

    fn ensure_form(
        &mut self,
        provider_id: &str,
        connect: &ConnectMethod,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .form
            .as_ref()
            .is_some_and(|form| form.provider_id == provider_id)
        {
            return;
        }
        let mut subscriptions = Vec::new();
        let mut input = |masked: bool,
                         placeholder: Option<SharedString>,
                         window: &mut Window,
                         cx: &mut Context<Self>| {
            let input = cx.new(|cx| {
                let mut state = InputState::new(window, cx).masked(masked);
                if let Some(placeholder) = placeholder {
                    state.set_placeholder(placeholder, window, cx);
                }
                state
            });
            subscriptions.push(
                cx.subscribe_in(&input, window, |this, _, event, window, cx| {
                    if matches!(event, InputEvent::PressEnter { .. }) {
                        this.save_key(window, cx);
                    }
                    cx.notify();
                }),
            );
            input
        };
        let fields = connect
            .fields()
            .iter()
            .map(|field| {
                (
                    field.key.clone(),
                    field.required,
                    input(false, Some(field.label.clone().into()), window, cx),
                )
            })
            .collect();
        let key = matches!(connect, ConnectMethod::Key { .. }).then(|| {
            input(
                true,
                Some(locale::strings(cx).get("settings.webSearch.keys.placeholder")),
                window,
                cx,
            )
        });
        self.form = Some(KeyForm {
            provider_id: provider_id.to_owned(),
            fields,
            key,
            busy: false,
            _subscriptions: subscriptions,
        });
    }

    fn open_entry(&self) -> Option<Entry> {
        let snapshot = self.load.ready()?;
        let id = self.open.as_ref()?;
        entries(snapshot)
            .into_iter()
            .find(|entry| &entry.provider.id == id)
    }

    fn save_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (_, keys_locked) = self.enterprise(cx);
        let (Some(entry), Some(target)) = (self.open_entry(), self.target.clone()) else {
            return;
        };
        let Some(connect) = entry
            .access
            .as_ref()
            .and_then(|access| access.connect.clone())
        else {
            return;
        };
        let Some(form) = &mut self.form else {
            return;
        };
        if keys_locked || form.busy || self.writes.closing() || !form.complete(cx) {
            return;
        }
        form.busy = true;
        let connection = form.connection(cx);
        let takes_key = matches!(connect, ConnectMethod::Key { .. });
        let (client, directory, provider_id) = (
            target.client.clone(),
            self.directory.clone(),
            entry.provider.id.clone(),
        );
        let (id, receipt) = self.writes.submit(&target, async move {
            client
                .connect_web_search(directory.as_deref(), &provider_id, &connect, &connection)
                .await
        });
        let name = entry.provider.name.clone();
        let provider_id = entry.provider.id.clone();
        let completion = cx.spawn_in(window, async move |this, cx| {
            let saved = matches!(receipt.await, Ok(Ok(())));
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, cx) {
                    return;
                }
                let strings = locale::strings(cx).clone();
                if let Some(form) = this
                    .form
                    .as_mut()
                    .filter(|form| form.provider_id == provider_id)
                {
                    form.busy = false;
                    if saved {
                        for input in form
                            .fields
                            .iter()
                            .map(|(_, _, input)| input)
                            .chain(&form.key)
                        {
                            input.update(cx, |input, cx| input.set_value("", window, cx));
                        }
                    }
                }
                let text =
                    match (saved, takes_key) {
                        (true, true) => strings
                            .format("settings.webSearch.toast.keySaved", &[("provider", &name)]),
                        (true, false) => strings
                            .format("settings.webSearch.toast.connected", &[("provider", &name)]),
                        (false, true) => strings.get("settings.webSearch.toast.keySaveFailed"),
                        (false, false) => strings.format(
                            "settings.webSearch.toast.connectFailed",
                            &[("provider", &name)],
                        ),
                    };
                this.toast(text, saved, window, cx);
                if saved {
                    this.refresh(cx);
                }
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    fn remove_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(entry), Some(target)) = (self.open_entry(), self.target.clone()) else {
            return;
        };
        let Some(KeyStatus::Stored { ids }) =
            entry.access.as_ref().map(|access| access.key.clone())
        else {
            return;
        };
        let Some(form) = &mut self.form else {
            return;
        };
        if form.busy || self.writes.closing() {
            return;
        }
        form.busy = true;
        let client = target.client.clone();
        let (id, receipt) =
            self.writes.submit(
                &target,
                async move { client.remove_web_search_key(&ids).await },
            );
        let completion = cx.spawn_in(window, async move |this, cx| {
            let removed = matches!(receipt.await, Ok(Ok(())));
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, cx) {
                    return;
                }
                if let Some(form) = &mut this.form {
                    form.busy = false;
                }
                if !removed {
                    let text = locale::strings(cx).get("settings.webSearch.toast.keyRemoveFailed");
                    this.toast(text, false, window, cx);
                }
                this.refresh(cx);
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    pub(crate) fn take_pending_write(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Option<tokio::sync::oneshot::Receiver<()>> {
        let pending = self.writes.take_pending_write();
        cx.notify();
        pending
    }

    pub(crate) fn cancel_close(&mut self, cx: &mut Context<Self>) {
        self.writes.cancel_close();
        cx.notify();
    }

    pub(crate) fn take_quit_write(&mut self, cx: &mut Context<Self>) -> Option<Task<()>> {
        self.writes.take_quit_write(self.network.take(), cx)
    }

    pub(crate) fn reveal(&mut self, item: &str, window: &mut Window, cx: &mut Context<Self>) {
        let index = match item {
            "web-search.provider" => PROVIDER,
            "web-search.providers" => PROVIDERS,
            _ => return,
        };
        self.open_provider(None, cx);
        cx.on_next_frame(window, move |this, window, cx| {
            this.anchors[index].scroll_to(window, cx);
        });
    }

    fn mode_section(&mut self, snapshot: &WebSearchSnapshot, cx: &mut Context<Self>) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let locked = snapshot.project_override.is_some() || self.writes.closing();
        let selected = &snapshot.selection;
        let mut options = vec![(
            WebSearchSelection::Default,
            "settings.webSearch.option.default",
            "default",
        )];
        if !snapshot.providers.is_empty() {
            options.push((
                WebSearchSelection::Random,
                "settings.webSearch.option.random",
                "random",
            ));
        }
        options.push((
            WebSearchSelection::Off,
            "settings.webSearch.option.off",
            "off",
        ));
        let mut group = div()
            .id("web-search-mode")
            .role(Role::Group)
            .aria_label(strings.get("settings.webSearch.section.provider"))
            .flex_row_from(direction)
            .items_center()
            .gap(px(2.0))
            .p(px(2.0))
            .h(gpui_kit::rems(2.0))
            .rounded(px(7.0))
            .bg(palette.elevated);
        for (choice, key, slug) in options {
            let id: SharedString = format!("web-search-mode-{slug}").into();
            let focus = focus_handle(&mut self.focus, &id, cx);
            let is_selected = selected == &choice;
            let chip = div()
                .id(id.clone())
                .accessibility_id(id)
                .role(Role::Button)
                .aria_label(strings.get(key))
                .aria_toggled(if is_selected {
                    Toggled::True
                } else {
                    Toggled::False
                })
                .when(!locked, |chip| chip.track_focus(&focus).tab_index(0))
                .h_full()
                .px(px(10.0))
                .rounded(px(5.0))
                .flex()
                .items_center()
                .when(is_selected, |chip| {
                    chip.bg(palette.background).font_weight(FontWeight::MEDIUM)
                })
                .when(locked, |chip| {
                    chip.opacity(0.5).text_color(palette.muted_foreground)
                })
                .when(!locked && !is_selected, |chip| chip.cursor_pointer())
                .child(strings.get(key));
            group = group.child(if locked {
                chip.test_support().into_any_element()
            } else {
                on_activate(chip, cx, move |this, window, cx| {
                    this.choose(choice.clone(), window, cx)
                })
                .test_support()
                .into_any_element()
            });
        }
        let provider_name = |id: &str| {
            snapshot
                .providers
                .iter()
                .find(|provider| provider.id == id)
                .map(|provider| provider.name.clone())
        };
        let status = match selected {
            WebSearchSelection::Default => {
                strings.get("settings.webSearch.option.defaultDescription")
            }
            WebSearchSelection::Random => {
                strings.get("settings.webSearch.option.randomDescription")
            }
            WebSearchSelection::Off => strings.get("settings.webSearch.mode.offDescription"),
            WebSearchSelection::Provider(id) => match provider_name(id) {
                Some(name) => strings.format(
                    "settings.webSearch.mode.providerDescription",
                    &[("provider", &name)],
                ),
                None => strings.format(
                    "settings.webSearch.mode.missingDescription",
                    &[("provider", id)],
                ),
            },
        };
        let mut rows = vec![
            group.into_any_element(),
            status_line("web-search-mode-status", status, cx),
        ];
        rows.extend(self.override_line(snapshot, cx));
        section_with_info(
            "settings.webSearch.section.provider",
            Some(strings.get("settings.webSearch.section.providerInfo")),
            true,
            rows,
            Some(self.anchors[PROVIDER].clone()),
            cx,
        )
    }

    fn override_line(&self, snapshot: &WebSearchSnapshot, cx: &App) -> Option<AnyElement> {
        snapshot.project_override.as_ref().map(|path| {
            helper(
                locale::strings(cx).format(
                    "settings.webSearch.state.projectOverride",
                    &[("path", path)],
                ),
                cx,
            )
        })
    }

    fn card(
        &mut self,
        entry: &Entry,
        snapshot: &WebSearchSnapshot,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let provider = &entry.provider;
        let in_use = snapshot.selection == WebSearchSelection::Provider(provider.id.clone());
        let key = entry.access.as_ref().map(|access| &access.key);
        let takes_key = matches!(
            entry
                .access
                .as_ref()
                .and_then(|access| access.connect.as_ref()),
            Some(ConnectMethod::Key { .. })
        );
        let needs = !entry.usable && key == Some(&KeyStatus::None);
        let pill = if in_use {
            Some((
                strings.get("settings.webSearch.card.inUse"),
                palette.status_success,
            ))
        } else if needs {
            Some((
                strings.get(if takes_key {
                    "settings.webSearch.card.needsKey"
                } else {
                    "settings.webSearch.card.needsSetup"
                }),
                palette.status_warning,
            ))
        } else {
            None
        };
        let footer = match key {
            Some(KeyStatus::Stored { .. }) => Some(strings.get(if takes_key {
                "settings.webSearch.keys.saved"
            } else {
                "settings.webSearch.keys.connected"
            })),
            Some(KeyStatus::Env { name }) => {
                Some(strings.format("settings.webSearch.keys.fromEnv", &[("name", name)]))
            }
            Some(KeyStatus::None) if entry.usable => {
                Some(strings.get("settings.webSearch.card.keyOptional"))
            }
            _ => None,
        };
        let locked = snapshot.project_override.is_some();
        let slug = provider.id.replace(['.', ' ', '/'], "-");
        let card_id: SharedString = format!("web-search-card-{slug}").into();
        let focus = focus_handle(&mut self.focus, &card_id, cx);
        let id = provider.id.clone();
        let body = on_activate(
            div()
                .id(card_id.clone())
                .accessibility_id(card_id)
                .role(Role::Button)
                .aria_label(SharedString::from(provider.name.clone()))
                .track_focus(&focus)
                .tab_index(0)
                .flex_1()
                .min_w_0()
                .cursor_pointer()
                .flex()
                .flex_col()
                .gap(px(10.0))
                .when(needs, |card| card.opacity(0.6))
                .child(
                    div()
                        .size(px(40.0))
                        .rounded(px(10.0))
                        .bg(palette.elevated)
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(glyph("global", 20.0, palette.muted_foreground)),
                )
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .truncate()
                        .child(provider.name.clone()),
                )
                .child(
                    div()
                        .flex_row_from(direction)
                        .items_center()
                        .gap(px(8.0))
                        .css_text(0.75, 1.0, cx)
                        .text_color(palette.muted_foreground)
                        .children(footer.map(|footer| div().min_w_0().truncate().child(footer)))
                        .children(pill.map(|(text, color)| {
                            div()
                                .px(px(6.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(color)
                                .text_color(color)
                                .child(text)
                        })),
                ),
            cx,
            move |this, _, cx| this.open_provider(Some(id.clone()), cx),
        )
        .test_support();
        let actions = (entry.usable && !in_use && !locked).then(|| {
            let label = strings.format(
                "settings.webSearch.card.actions",
                &[("provider", &provider.name)],
            );
            let use_label = strings.get("settings.webSearch.actions.use");
            let page = cx.weak_entity();
            let id = provider.id.clone();
            Button::new(SharedString::from(format!(
                "web-search-card-{slug}-actions"
            )))
            .accessibility_id(format!("web-search-card-{slug}-actions"))
            .ghost()
            .with_size(Size::Small)
            .w(px(24.0))
            .p_0()
            .accessibility_label(label.clone())
            .tooltip(label)
            .child(glyph("more-2", 16.0, palette.muted_foreground))
            .dropdown_menu_with_anchor(
                if direction == Direction::RightToLeft {
                    Anchor::TopLeft
                } else {
                    Anchor::TopRight
                },
                move |menu, _, _| {
                    let (page, id) = (page.clone(), id.clone());
                    menu.item(PopupMenuItem::new(use_label.clone()).on_click(
                        move |_, window, cx| {
                            let _ = page.update(cx, |page, cx| {
                                page.choose(WebSearchSelection::Provider(id.clone()), window, cx)
                            });
                        },
                    ))
                },
            )
        });
        div()
            .w(px(240.0))
            .max_w_full()
            .p(px(14.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(palette.border)
            .flex_row_from(direction)
            .items_start()
            .gap(px(4.0))
            .child(body)
            .children(actions)
            .into_any_element()
    }

    fn list_view(
        &mut self,
        snapshot: &WebSearchSnapshot,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let strings = locale::strings(cx).clone();
        let mode = self.mode_section(snapshot, cx);
        let entries = entries(snapshot);
        let mut rows = Vec::new();
        if entries.is_empty() {
            rows.push(helper(
                strings.get("settings.webSearch.state.noProviders"),
                cx,
            ));
        } else {
            let cards: Vec<_> = entries
                .iter()
                .map(|entry| self.card(entry, snapshot, cx))
                .collect();
            let direction = strings.direction();
            rows.push(
                div()
                    .flex_row_from(direction)
                    .flex_wrap()
                    .gap(px(12.0))
                    .children(cards)
                    .into_any_element(),
            );
        }
        if snapshot.accounts.is_none() {
            rows.push(helper(
                strings.get("settings.webSearch.state.keysUnavailable"),
                cx,
            ));
        }
        vec![
            mode,
            section_with_info(
                "settings.webSearch.section.providers",
                Some(strings.get("settings.webSearch.section.providersInfo")),
                false,
                rows,
                Some(self.anchors[PROVIDERS].clone()),
                cx,
            ),
        ]
    }

    fn detail_view(
        &mut self,
        entry: &Entry,
        snapshot: &WebSearchSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let strings = locale::strings(cx).clone();
        let direction = strings.direction();
        let provider = &entry.provider;
        let (enterprise, keys_locked) = self.enterprise(cx);
        let locked = snapshot.project_override.is_some();
        let in_use = snapshot.selection == WebSearchSelection::Provider(provider.id.clone());
        let connect = entry
            .access
            .as_ref()
            .and_then(|access| access.connect.clone());
        let back_label = strings.get("settings.webSearch.detail.back");
        let back = on_activate(
            div()
                .id("web-search-back")
                .accessibility_id("web-search-back")
                .role(Role::Button)
                .aria_label(back_label)
                .cursor_pointer()
                .child(glyph(
                    if direction == Direction::RightToLeft {
                        "arrow-right"
                    } else {
                        "arrow-left"
                    },
                    16.0,
                    cx.global::<Palette>().foreground,
                )),
            cx,
            |this, _, cx| this.open_provider(None, cx),
        )
        .test_support();
        let title = div()
            .flex_row_from(direction)
            .items_center()
            .gap(px(8.0))
            .mb(px(24.0))
            .child(back)
            .child(
                div()
                    .id("web-search-provider-title")
                    .role(Role::Heading)
                    .aria_label(SharedString::from(provider.name.clone()))
                    .css_text(1.125, 1.5, cx)
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(provider.name.clone()),
            )
            .into_any_element();
        let use_line = if in_use {
            Some(strings.format(
                "settings.webSearch.mode.providerDescription",
                &[("provider", &provider.name)],
            ))
        } else if entry.usable {
            None
        } else if matches!(connect, Some(ConnectMethod::Form { .. })) {
            Some(strings.format(
                "settings.webSearch.detail.needsSetup",
                &[("provider", &provider.name)],
            ))
        } else {
            Some(strings.format(
                "settings.webSearch.detail.needsKey",
                &[("provider", &provider.name)],
            ))
        };
        let mut choose_rows: Vec<AnyElement> = use_line
            .map(|line| status_line("web-search-use-line", line, cx))
            .into_iter()
            .collect();
        if entry.usable && !in_use {
            let id = provider.id.clone();
            choose_rows.push(button(
                "web-search-use".into(),
                strings.get("settings.webSearch.actions.use"),
                !locked,
                cx,
                move |this, window, cx| {
                    this.choose(WebSearchSelection::Provider(id.clone()), window, cx)
                },
            ));
        }
        choose_rows.extend(self.override_line(snapshot, cx));
        let mut key_rows = Vec::new();
        if enterprise {
            key_rows.push(helper(
                strings.get("settings.webSearch.keys.enterpriseMode"),
                cx,
            ));
        }
        match (&entry.access, &connect) {
            (None, _) => key_rows.push(helper(
                strings.get("settings.webSearch.state.keysUnavailable"),
                cx,
            )),
            (Some(access), Some(connect)) => {
                key_rows.push(self.key_row(provider, access, connect, keys_locked, window, cx))
            }
            (Some(_), None) => {
                key_rows.push(helper(strings.get("settings.webSearch.detail.noKey"), cx))
            }
        }
        let block = |rows: Vec<AnyElement>, first: bool, cx: &App| {
            div()
                .when(!first, |block| {
                    block
                        .mt(px(32.0))
                        .pt(px(24.0))
                        .border_t_1()
                        .border_color(cx.global::<Palette>().border)
                })
                .flex()
                .flex_col()
                .gap(px(8.0))
                .children(rows)
                .into_any_element()
        };
        let mut view = vec![title];
        if !choose_rows.is_empty() {
            view.push(block(choose_rows, true, cx));
        }
        view.push(block(key_rows, view.len() == 1, cx));
        view
    }

    fn key_row(
        &mut self,
        provider: &WebSearchProvider,
        access: &ProviderAccess,
        connect: &ConnectMethod,
        locked: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let takes_key = matches!(connect, ConnectMethod::Key { .. });
        let names = access.env_names.join(", ");
        let mut hints: Vec<String> = Vec::new();
        for field in connect.fields() {
            hints.extend(field.description.clone());
            if let Some(example) = &field.placeholder {
                hints.push(
                    strings
                        .format(
                            "settings.webSearch.keys.fieldExample",
                            &[("example", example)],
                        )
                        .to_string(),
                );
            }
        }
        if !access.env_names.is_empty() {
            let key = if takes_key {
                "settings.webSearch.keys.envHint"
            } else {
                "settings.webSearch.keys.envHintForm"
            };
            hints.push(strings.format(key, &[("names", &names)]).to_string());
        }
        let info = (!hints.is_empty()).then(|| SharedString::from(hints.join("\n")));
        let label = if takes_key {
            strings.get("settings.webSearch.keys.label")
        } else if let [field] = connect.fields() {
            field.label.clone().into()
        } else {
            strings.get("settings.webSearch.keys.connectionLabel")
        };
        self.ensure_form(&provider.id, connect, window, cx);
        let form = self.form.as_ref().expect("ensured");
        let busy = form.busy || self.writes.closing();
        let control = match &access.key {
            KeyStatus::Stored { .. } => div()
                .flex_row_from(direction)
                .items_center()
                .gap(px(8.0))
                .child(
                    div()
                        .css_text(0.8125, 1.25, cx)
                        .text_color(palette.muted_foreground)
                        .child(strings.get(if takes_key {
                            "settings.webSearch.keys.saved"
                        } else {
                            "settings.webSearch.keys.connected"
                        })),
                )
                .child(button(
                    "web-search-key-remove".into(),
                    strings.get("settings.webSearch.keys.remove"),
                    !busy,
                    cx,
                    |this, window, cx| this.remove_key(window, cx),
                ))
                .into_any_element(),
            KeyStatus::Env { name } => helper(
                strings.format("settings.webSearch.keys.fromEnv", &[("name", name)]),
                cx,
            ),
            _ if locked => div().into_any_element(),
            _ => {
                let mut inputs: Vec<AnyElement> = Vec::new();
                for (index, (field, (_, _, input))) in
                    connect.fields().iter().zip(&form.fields).enumerate()
                {
                    let id = format!("web-search-field-{index}");
                    inputs.push(text_field(
                        input,
                        id,
                        strings.format(
                            "settings.webSearch.keys.fieldAria",
                            &[("provider", &provider.name), ("field", &field.label)],
                        ),
                        busy,
                    ));
                }
                if let Some(key) = &form.key {
                    inputs.push(text_field(
                        key,
                        "web-search-key".to_owned(),
                        strings.format(
                            "settings.webSearch.keys.inputAria",
                            &[("provider", &provider.name)],
                        ),
                        busy,
                    ));
                }
                let complete = form.complete(cx);
                let save = button(
                    "web-search-key-save".into(),
                    strings.get("settings.webSearch.keys.save"),
                    !busy && complete,
                    cx,
                    |this, window, cx| this.save_key(window, cx),
                );
                let last = inputs.pop();
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .children(inputs)
                    .child(
                        div()
                            .flex_row_from(direction)
                            .items_center()
                            .gap(px(8.0))
                            .children(last)
                            .child(save),
                    )
                    .into_any_element()
            }
        };
        field_row("web-search.key", label, info, control, None, cx)
    }
}

fn text_field(
    input: &Entity<InputState>,
    id: String,
    aria: SharedString,
    disabled: bool,
) -> AnyElement {
    div()
        .w(px(280.0))
        .max_w_full()
        .h(gpui_kit::rems(2.0))
        .child(
            Input::new(input)
                .id(SharedString::from(id.clone()))
                .accessibility_id(id)
                .aria_label(aria)
                .disabled(disabled)
                .w_full()
                .h(gpui_kit::rems(2.0)),
        )
        .into_any_element()
}

/// A helper line that accessibility clients read as the current status.
fn status_line(id: &'static str, text: SharedString, cx: &App) -> AnyElement {
    div()
        .id(id)
        .accessibility_id(id)
        .role(Role::Status)
        .aria_label(text.clone())
        .child(helper(text, cx))
        .into_any_element()
}

impl Render for WebSearchPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let strings = locale::strings(cx).clone();
        let frame = page_frame(
            "web-search-settings-page",
            Page::WebSearch,
            &self.scroll,
            cx,
        );
        if self.target.is_none() {
            return frame.child(helper(strings.get("common.unavailable"), cx));
        }
        let body = match self.load.clone() {
            Load::Ready(snapshot) => match self.open_entry() {
                Some(entry) => self.detail_view(&entry, &snapshot, window, cx),
                None => self.list_view(&snapshot, cx),
            },
            Load::Failed => vec![load_failed(
                "web-search-load-failed",
                strings.get("settings.webSearch.state.loadFailed"),
                strings.get("settings.webSearch.actions.retry"),
                cx,
                |this, cx| this.refresh(cx),
            )],
            Load::Loading => vec![helper(strings.get("settings.webSearch.state.loading"), cx)],
        };
        frame.children(body)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use gpui_kit::TestAppContext;
    use gpui_kit::test::TestWindowExt;
    use openchamber_native_transport::enterprise_policy::ServerPolicy;
    use serde_json::{Value, json};

    use super::*;
    use crate::settings_test_server::{Server, open, settings, settle};

    struct Fixture {
        server: Server,
        config: Arc<Mutex<Value>>,
        fail_reads: Arc<AtomicBool>,
        fail_writes: Arc<AtomicBool>,
        override_path: Arc<Mutex<Value>>,
    }

    fn fixture() -> Fixture {
        let config = Arc::new(Mutex::new(json!({"provider": "exa"})));
        let override_path = Arc::new(Mutex::new(Value::Null));
        let (fail_reads, fail_writes) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let (stored, reads, writes, project) = (
            Arc::clone(&config),
            Arc::clone(&fail_reads),
            Arc::clone(&fail_writes),
            Arc::clone(&override_path),
        );
        let connected = Arc::new(AtomicBool::new(false));
        // With no project selected, this host serves the directory of its fixture project.
        let location = json!({"directory": "/work/app"});
        let server = Server::new(move |request| {
            let fail = |flag: &AtomicBool| flag.load(Ordering::SeqCst);
            if request.is("GET", "/api/websearch/provider") {
                if fail(&reads) {
                    return (503, json!({"error": "down"}));
                }
                return (
                    200,
                    json!({
                        "location": location,
                        "data": [
                            {"id": "tavily", "name": "Tavily"},
                            {"id": "exa", "name": "Exa"}
                        ]
                    }),
                );
            }
            if request.is("GET", "/api/config") {
                return (
                    200,
                    json!([{"type": "document", "info": {"websearch": stored.lock().expect("fixture").clone()}}]),
                );
            }
            if request.is("GET", "/api/config/websearch") {
                return (
                    200,
                    json!({"projectPath": project.lock().expect("fixture").clone()}),
                );
            }
            if request.is("GET", "/api/integration") {
                let tavily = if connected.load(Ordering::SeqCst) {
                    json!([{"type": "credential", "id": "cred-1", "label": "Fixture", "method": "key"}])
                } else {
                    json!([])
                };
                return (
                    200,
                    json!({
                        "location": location,
                        "data": [
                            {"id": "exa", "name": "Exa", "methods": [{"type": "key"}], "connections": []},
                            {
                                "id": "tavily",
                                "name": "Tavily",
                                "methods": [{"type": "key"}, {"type": "env", "names": ["TAVILY_API_KEY"]}],
                                "connections": tavily
                            }
                        ]
                    }),
                );
            }
            if request.is("PUT", "/api/config/websearch") {
                if fail(&writes) {
                    return (500, json!({"error": "disk full"}));
                }
                *stored.lock().expect("fixture") = match &request.body["selection"] {
                    Value::Null => Value::Null,
                    Value::Bool(false) => json!(false),
                    Value::String(id) => json!({"provider": id}),
                    _ => unreachable!(),
                };
                return (200, json!({"success": true}));
            }
            if request.is("POST", "/api/integration/tavily/connect/key") {
                if fail(&writes) {
                    return (
                        403,
                        json!({"error": "enterprise", "code": "enterprise_mode"}),
                    );
                }
                connected.store(true, Ordering::SeqCst);
                return (204, json!(null));
            }
            if request.is("DELETE", "/api/credential/cred-1") {
                connected.store(false, Ordering::SeqCst);
                return (204, json!(null));
            }
            (404, json!({"error": "not in this fixture"}))
        });
        Fixture {
            server,
            config,
            fail_reads,
            fail_writes,
            override_path,
        }
    }

    fn page(workspace: &Entity<Workspace>, cx: &TestAppContext) -> Entity<WebSearchPage> {
        let settings = settings(workspace, cx);
        cx.read(|cx| settings.read(cx).web_search.clone())
    }

    /// Enterprise mode off on the machine and on the server.
    fn open_unrestricted(
        fixture: &Fixture,
        cx: &mut TestAppContext,
    ) -> (
        gpui_kit::AnyWindowHandle,
        Entity<Workspace>,
        Entity<WebSearchPage>,
    ) {
        let (window, workspace) = open(&fixture.server, Page::WebSearch, cx);
        workspace.update(cx, |workspace, cx| {
            workspace.enterprise.status = crate::enterprise::PolicyStatus {
                enabled: false,
                unavailable: false,
            };
            workspace.enterprise.server = Some(ServerPolicy::default());
            cx.notify();
        });
        settle(window, cx);
        let page = page(&workspace, cx);
        (window, workspace, page)
    }

    fn snapshot(page: &Entity<WebSearchPage>, cx: &TestAppContext) -> WebSearchSnapshot {
        cx.read(|cx| page.read(cx).load.ready().cloned().expect("loaded"))
    }

    fn type_key(
        window: gpui_kit::AnyWindowHandle,
        page: &Entity<WebSearchPage>,
        text: &str,
        cx: &mut TestAppContext,
    ) {
        let text = text.to_owned();
        cx.update_window(window, |_, window, cx| {
            page.update(cx, |page, cx| {
                let key = page
                    .form
                    .as_ref()
                    .expect("form")
                    .key
                    .clone()
                    .expect("key field");
                key.update(cx, |input, cx| input.set_value(text, window, cx));
                page.save_key(window, cx);
            });
        })
        .expect("fixture");
        settle(window, cx);
    }

    #[gpui_kit::test]
    fn web_search_settings_load_sorts_providers_and_reads_the_choice(cx: &mut TestAppContext) {
        let fixture = fixture();
        let (window, _workspace, page) = open_unrestricted(&fixture, cx);
        let loaded = snapshot(&page, cx);
        assert_eq!(loaded.selection, WebSearchSelection::Provider("exa".into()));
        let names: Vec<_> = entries(&loaded)
            .into_iter()
            .map(|entry| entry.provider.name)
            .collect();
        assert_eq!(names, ["Exa", "Tavily"]);
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.try_find("web-search-mode-random").is_some());
            assert!(window.try_find("web-search-card-exa").is_some());
        })
        .expect("fixture");
    }

    #[gpui_kit::test]
    fn web_search_settings_failed_read_offers_retry_never_an_empty_list(cx: &mut TestAppContext) {
        let fixture = fixture();
        fixture.fail_reads.store(true, Ordering::SeqCst);
        let (window, _workspace, page) = open_unrestricted(&fixture, cx);
        cx.read(|cx| assert_eq!(page.read(cx).load, Load::Failed));
        fixture.fail_reads.store(false, Ordering::SeqCst);
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.try_find("web-search-card-exa").is_none());
            window.click("web-search-load-failed-retry", cx);
        })
        .expect("fixture");
        settle(window, cx);
        assert_eq!(snapshot(&page, cx).providers.len(), 2);
    }

    #[gpui_kit::test]
    fn web_search_settings_choice_saves_and_a_failed_write_goes_back(cx: &mut TestAppContext) {
        let fixture = fixture();
        let (window, _workspace, page) = open_unrestricted(&fixture, cx);
        cx.update_window(window, |_, window, cx| {
            window.click("web-search-mode-off", cx)
        })
        .expect("fixture");
        settle(window, cx);
        assert_eq!(*fixture.config.lock().expect("fixture"), json!(false));
        assert_eq!(snapshot(&page, cx).selection, WebSearchSelection::Off);

        fixture.fail_writes.store(true, Ordering::SeqCst);
        cx.update_window(window, |_, window, cx| {
            window.click("web-search-mode-random", cx)
        })
        .expect("fixture");
        settle(window, cx);
        assert_eq!(
            snapshot(&page, cx).selection,
            WebSearchSelection::Off,
            "the failed choice goes back"
        );
        cx.read(|cx| {
            assert_eq!(
                page.read(cx).notice.as_deref(),
                Some("Couldn't save the web search choice.")
            )
        });
    }

    #[gpui_kit::test]
    fn web_search_settings_project_override_locks_the_choice(cx: &mut TestAppContext) {
        let fixture = fixture();
        *fixture.override_path.lock().expect("fixture") = json!("/work/app/opencode.json");
        let (window, _workspace, _page) = open_unrestricted(&fixture, cx);
        cx.update_window(window, |_, window, cx| {
            window.click("web-search-mode-off", cx)
        })
        .expect("fixture");
        settle(window, cx);
        assert!(
            fixture.server.writes().is_empty(),
            "a project config would snap the choice back"
        );
    }

    #[gpui_kit::test]
    fn web_search_settings_key_saves_removes_and_a_failed_save_keeps_the_typed_key(
        cx: &mut TestAppContext,
    ) {
        let fixture = fixture();
        let (window, _workspace, page) = open_unrestricted(&fixture, cx);
        page.update(cx, |page, cx| page.open_provider(Some("tavily".into()), cx));
        settle(window, cx);
        fixture.fail_writes.store(true, Ordering::SeqCst);
        type_key(window, &page, "sk-first", cx);
        cx.read(|cx| {
            let page = page.read(cx);
            assert_eq!(page.notice.as_deref(), Some("Couldn't save the key."));
            let key = page
                .form
                .as_ref()
                .expect("fixture")
                .key
                .clone()
                .expect("fixture");
            assert_eq!(
                key.read(cx).value().as_ref(),
                "sk-first",
                "the typed key stays to retry"
            );
        });
        fixture.fail_writes.store(false, Ordering::SeqCst);
        cx.update_window(window, |_, window, cx| {
            page.update(cx, |page, cx| page.save_key(window, cx))
        })
        .expect("fixture");
        settle(window, cx);
        let connects: Vec<_> = fixture
            .server
            .writes()
            .into_iter()
            .filter(|request| request.is("POST", "/api/integration/tavily/connect/key"))
            .collect();
        assert_eq!(
            connects.last().expect("fixture").body,
            json!({"key": "sk-first"})
        );
        let tavily = snapshot(&page, cx).accounts.expect("fixture").access["tavily"].clone();
        assert_eq!(
            tavily.key,
            KeyStatus::Stored {
                ids: vec!["cred-1".into()]
            }
        );
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(
                window.try_find("web-search-key").is_none(),
                "a saved key shows Remove"
            );
            window.click("web-search-key-remove", cx);
        })
        .expect("fixture");
        settle(window, cx);
        assert!(
            fixture
                .server
                .writes()
                .iter()
                .any(|request| request.is("DELETE", "/api/credential/cred-1"))
        );
        assert_eq!(
            snapshot(&page, cx).accounts.expect("fixture").access["tavily"].key,
            KeyStatus::None
        );
    }

    #[gpui_kit::test]
    fn web_search_settings_enterprise_or_unknown_policy_takes_no_key(cx: &mut TestAppContext) {
        let fixture = fixture();
        let (window, workspace, page) = open_unrestricted(&fixture, cx);
        page.update(cx, |page, cx| page.open_provider(Some("tavily".into()), cx));
        settle(window, cx);
        for policy in [
            Some(ServerPolicy {
                enterprise_mode: true,
                ..ServerPolicy::default()
            }),
            None,
        ] {
            workspace.update(cx, |workspace, cx| {
                workspace.enterprise.server = policy.clone();
                cx.notify();
            });
            settle(window, cx);
            cx.update_window(window, |_, window, cx| {
                window.render_frame(cx);
                assert!(
                    window.try_find("web-search-key").is_none(),
                    "no key field: {policy:?}"
                );
                page.update(cx, |page, cx| page.save_key(window, cx));
            })
            .expect("fixture");
            settle(window, cx);
        }
        assert!(
            fixture.server.writes().is_empty(),
            "nothing reaches the connect route"
        );
    }

    #[gpui_kit::test]
    fn web_search_settings_runtime_switch_starts_over(cx: &mut TestAppContext) {
        use crate::settings_controls::tests::retarget;
        let first = fixture();
        let second = fixture();
        *second.config.lock().expect("fixture") = json!(false);
        let (window, workspace, page) = open_unrestricted(&first, cx);
        page.update(cx, |page, cx| page.open_provider(Some("tavily".into()), cx));
        retarget(&workspace, &second.server, cx);
        settle(window, cx);
        cx.read(|cx| {
            assert!(
                page.read(cx).open.is_none(),
                "another server's screen closes"
            )
        });
        assert_eq!(snapshot(&page, cx).selection, WebSearchSelection::Off);
    }
}
