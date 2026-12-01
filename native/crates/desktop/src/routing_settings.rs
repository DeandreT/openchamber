//! Settings → Routing (`RoutingPage.tsx`): Auto mode, its fallback model and
//! thinking, and the categories Auto sorts prompts into.
//!
//! The server owns the config (`/api/routing`). Every edit changes the draft
//! and saves the whole draft 500 ms later, as the reference debounces; saves
//! run in order through `SettingsWrites`. The server's copy replaces the draft
//! only while no edit waits and no save is in flight, unless it is just the
//! trimmed form of what is on screen. An edit remembers the server it was made
//! against and is dropped rather than sent to another one. A failed save keeps
//! the draft and offers Retry; the next edit sends the draft again too. Each
//! saved or read state also sets the composer's Auto and safety-net readiness.

use std::collections::HashMap;
use std::time::Duration;

use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::searchable_list::{SearchableListItem, SearchableVec};
use gpui_kit::component::select::{Select, SelectEvent, SelectState};
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable, IndexPath};
use gpui_kit::{
    AnyElement, App, AppContext, Context, Entity, FocusHandle, FontWeight, InteractiveElement,
    IntoElement, ParentElement, Render, Role, ScrollAnchor, ScrollHandle, SharedString,
    StatefulInteractiveElement, Styled, Subscription, Task, TestSupportExt, WeakEntity, Window,
    div, prelude::FluentBuilder, px,
};
use openchamber_native_core::send_config::{AgentMode, CatalogProvider};
use openchamber_native_transport::routing::{
    ModelRef, RoutingCategory, RoutingConfig, RoutingError, RoutingFallback, RoutingState,
};

use crate::activation::on_activate;
use crate::baseline::CssTextExt;
use crate::chrome::glyph_in;
use crate::locale;
use crate::logical::LogicalStyledExt;
use crate::network::{Network, NetworkTask};
use crate::settings_controls::{
    ServerTarget, SettingsWrites, button, checkbox_row, field_row, focus_handle, helper,
    load_failed, page_frame, same_target, section_with_info,
};
use crate::settings_navigation::Page;
use crate::theme::Palette;
use crate::workspace::Workspace;

const SAVE_DEBOUNCE: Duration = Duration::from_millis(500);
const ENABLED: usize = 0;
const PRESERVE_CACHE: usize = 1;
const FALLBACK_MODEL: usize = 2;
const ADD_CATEGORY: usize = 3;

#[derive(Clone, PartialEq, Eq)]
struct Choice {
    value: String,
    label: SharedString,
}

impl SearchableListItem for Choice {
    type Value = String;
    fn title(&self) -> SharedString {
        self.label.clone()
    }
    fn value(&self) -> &String {
        &self.value
    }
}

type Picker = Entity<SelectState<SearchableVec<Choice>>>;

/// `slugify` in the reference.
fn slugify(name: &str) -> String {
    let mut slug = String::new();
    for character in name.to_lowercase().chars() {
        if character.is_ascii_lowercase() || character.is_ascii_digit() {
            slug.push(character);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.trim_matches('-').chars().take(64).collect()
}

/// The saved level, or none when the model does not list it; a model with
/// no known levels keeps what was saved (`knownVariant`).
fn known_variant(value: Option<&str>, variants: &[String]) -> Option<String> {
    value
        .filter(|value| variants.is_empty() || variants.iter().any(|variant| variant == value))
        .map(str::to_owned)
}

fn variant_label(variant: &str) -> String {
    let mut characters = variant.chars();
    characters
        .next()
        .map(|first| first.to_uppercase().chain(characters).collect())
        .unwrap_or_default()
}

fn model_value(model: &ModelRef) -> String {
    format!("{}/{}", model.provider_id, model.model_id)
}

fn parse_model(value: &str) -> Option<ModelRef> {
    let (provider, model) = value.split_once('/')?;
    (!provider.is_empty() && !model.is_empty()).then(|| ModelRef {
        provider_id: provider.to_owned(),
        model_id: model.to_owned(),
    })
}

/// The open category's text fields and pickers.
struct CategoryEditor {
    id: String,
    name: Entity<InputState>,
    description: Entity<TextareaState>,
    model: Picker,
    agent: Picker,
    variant: Picker,
    _subscriptions: Vec<Subscription>,
}

pub(crate) struct RoutingPage {
    owner: WeakEntity<Workspace>,
    network: Option<Network>,
    target: Option<ServerTarget>,
    /// The server's last answer for `target`.
    state: Option<RoutingState>,
    load_error: Option<String>,
    draft: Option<RoutingConfig>,
    /// An edit not handed to `writes` yet, with the server it was made on.
    pending: Option<(RoutingConfig, ServerTarget)>,
    in_flight: usize,
    save_failed: bool,
    timer: Option<Task<()>>,
    writes: SettingsWrites,
    prefilled: bool,
    expanded: Option<String>,
    editor: Option<CategoryEditor>,
    /// The draft changed outside the open editor's fields; the next render
    /// shows it there.
    sync_editor: bool,
    new_name: Entity<InputState>,
    fallback_model: Picker,
    fallback_variant: Picker,
    shown: bool,
    read_revision: u64,
    read: Option<Task<()>>,
    scroll: ScrollHandle,
    anchors: [ScrollAnchor; 4],
    focus: HashMap<SharedString, FocusHandle>,
    _subscriptions: Vec<Subscription>,
}

fn picker(window: &mut Window, cx: &mut Context<RoutingPage>) -> Picker {
    cx.new(|cx| SelectState::new(SearchableVec::new(Vec::new()), None, window, cx))
}

/// Shows `choices` with `selected` unless the picker already does.
fn sync_picker(
    picker: &Picker,
    choices: Vec<Choice>,
    selected: &str,
    window: &mut Window,
    cx: &mut App,
) {
    picker.update(cx, |picker, cx| {
        let index = choices.iter().position(|choice| choice.value == selected);
        if picker.selected_value().map(String::as_str) == index.map(|_| selected)
            && picker.selected_index(cx).map(|path| path.row) == index
        {
            return;
        }
        picker.set_items(SearchableVec::new(choices), window, cx);
        picker.set_selected_index(index.map(IndexPath::new), window, cx);
    });
}

impl RoutingPage {
    pub(crate) fn new(
        owner: WeakEntity<Workspace>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let placeholder = locale::strings(cx).get("settings.routing.categories.addPlaceholder");
        let new_name = cx.new(|cx| {
            let mut state = InputState::new(window, cx);
            state.set_placeholder(placeholder, window, cx);
            state
        });
        let fallback_model = picker(window, cx);
        let fallback_variant = picker(window, cx);
        let mut subscriptions = vec![
            cx.subscribe_in(&new_name, window, |this, input, event, window, cx| {
                match event {
                    InputEvent::PressEnter { .. } => this.add_category(window, cx),
                    InputEvent::Change => {
                        let value = input.read(cx).value().to_string();
                        if value.chars().count() > 60 {
                            let value: String = value.chars().take(60).collect();
                            input.update(cx, |input, cx| input.set_value(value, window, cx));
                        }
                    }
                    _ => {}
                }
                cx.notify();
            }),
            cx.subscribe_in(&fallback_model, window, |this, _, event, _, cx| {
                if let SelectEvent::Confirm(Some(value)) = event
                    && let Some(model) = parse_model(value)
                {
                    this.update(cx, |config| {
                        config.fallback = Some(RoutingFallback {
                            model,
                            variant: None,
                        })
                    });
                }
            }),
            cx.subscribe_in(&fallback_variant, window, |this, _, event, _, cx| {
                if let SelectEvent::Confirm(Some(value)) = event {
                    let variant = (!value.is_empty()).then(|| value.clone());
                    this.update(cx, |config| {
                        if let Some(fallback) = &mut config.fallback {
                            fallback.variant = variant;
                        }
                    });
                }
            }),
        ];
        if let Some(workspace) = owner.upgrade() {
            subscriptions.push(cx.observe(&workspace, |this, _, cx| {
                let target = ServerTarget::capture(&this.owner, this.network.as_ref(), cx);
                if same_target(this.target.as_ref(), target.as_ref()) {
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
            state: None,
            load_error: None,
            draft: None,
            pending: None,
            in_flight: 0,
            save_failed: false,
            timer: None,
            writes: SettingsWrites::default(),
            prefilled: false,
            expanded: None,
            editor: None,
            sync_editor: false,
            new_name,
            fallback_model,
            fallback_variant,
            shown: false,
            read_revision: 0,
            read: None,
            anchors: std::array::from_fn(|_| ScrollAnchor::for_handle(scroll.clone())),
            scroll,
            focus: HashMap::new(),
            _subscriptions: subscriptions,
        }
    }

    /// Settings shows or leaves the page. Showing reads again; leaving sends
    /// a waiting edit at once, as the reference's unmount does.
    pub(crate) fn set_shown(&mut self, shown: bool, cx: &mut Context<Self>) {
        let was_shown = std::mem::replace(&mut self.shown, shown);
        if shown && !was_shown {
            self.refresh(cx);
        } else if !shown {
            self.flush(cx);
        }
    }

    /// Lets go of another server's state; its accepted saves still finish.
    fn retire(&mut self) {
        self.state = None;
        self.load_error = None;
        self.draft = None;
        self.pending = None;
        self.timer = None;
        self.in_flight = 0;
        self.save_failed = false;
        self.prefilled = false;
        self.expanded = None;
        self.editor = None;
        self.read = None;
    }

    pub(crate) fn refresh(&mut self, cx: &mut Context<Self>) {
        let target = ServerTarget::capture(&self.owner, self.network.as_ref(), cx);
        if !same_target(self.target.as_ref(), target.as_ref()) {
            self.retire();
        }
        self.target = target.clone();
        let Some(target) = target else {
            cx.notify();
            return;
        };
        self.read_revision += 1;
        let revision = self.read_revision;
        let client = target.client.clone();
        let reading =
            NetworkTask::spawn_on(&target.network, async move { client.routing_state().await });
        self.read = Some(cx.spawn(async move |this, cx| {
            let result = reading.await;
            let _ = this.update(cx, |this, cx| {
                if this.read_revision != revision || !this.current(&target, cx) {
                    return;
                }
                this.read = None;
                match result {
                    Some(Ok(state)) => {
                        this.load_error = None;
                        this.adopt(&target, state, cx);
                    }
                    // A failed read keeps what this server said before; it
                    // is not "routing is off".
                    Some(Err(error)) => this.load_error = Some(error.to_string()),
                    None => {
                        this.load_error = Some(
                            RoutingError::from(
                                openchamber_native_transport::error::TransportError::Cancelled,
                            )
                            .to_string(),
                        )
                    }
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
    }

    /// Takes a server answer: the composer's readiness always, the draft only
    /// while nothing is mid-edit.
    fn adopt(&mut self, target: &ServerTarget, state: RoutingState, cx: &mut Context<Self>) {
        let readiness = state.readiness();
        let runtime = target.runtime.clone();
        let generation = target.generation;
        let _ = self.owner.update(cx, |workspace, cx| {
            if workspace.runtime == runtime
                && workspace
                    .connection
                    .as_ref()
                    .is_some_and(|connection| connection.generation == generation)
            {
                workspace.apply_routing(readiness);
                cx.notify();
            }
        });
        if self.pending.is_none() && self.in_flight == 0 {
            let keep = matches!(
                (&self.draft, &state.config),
                (Some(draft), Some(server)) if server.is_stored_form_of(draft)
            );
            if !keep {
                self.draft = state.config.clone();
                self.sync_editor = true;
            }
        }
        self.state = Some(state);
        self.prefill(cx);
    }

    /// A first visit starts from the session default model when no fallback
    /// is set, unless that default is Auto itself.
    fn prefill(&mut self, cx: &mut Context<Self>) {
        if self.prefilled
            || self
                .state
                .as_ref()
                .and_then(|state| state.config.as_ref())
                .is_none_or(|config| config.fallback.is_some())
        {
            return;
        }
        let Some(settings) = self
            .owner
            .upgrade()
            .and_then(|owner| owner.read(cx).send_catalog.settings.clone())
        else {
            return;
        };
        let Some(model) = settings.default_model.as_deref().and_then(parse_model) else {
            return;
        };
        if model.provider_id == "openchamber" && model.model_id == "auto" {
            return;
        }
        self.prefilled = true;
        let variant = settings.default_variant.clone();
        self.update(cx, |config| {
            if config.fallback.is_none() {
                config.fallback = Some(RoutingFallback { model, variant });
            }
        });
    }

    fn editable(&self) -> bool {
        self.draft.is_some() && self.target.is_some() && !self.writes.closing()
    }

    /// Changes the draft and schedules its save.
    fn update(&mut self, cx: &mut Context<Self>, mutate: impl FnOnce(&mut RoutingConfig)) {
        if !self.editable() {
            return;
        }
        let (Some(draft), Some(target)) = (self.draft.as_mut(), self.target.clone()) else {
            return;
        };
        mutate(draft);
        self.pending = Some((draft.clone(), target));
        self.timer = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(SAVE_DEBOUNCE).await;
            let _ = this.update(cx, |this, cx| this.flush(cx));
        }));
        cx.notify();
    }

    fn update_category(
        &mut self,
        id: &str,
        cx: &mut Context<Self>,
        mutate: impl FnOnce(&mut RoutingCategory),
    ) {
        self.update(cx, |config| {
            if let Some(category) = config
                .categories
                .iter_mut()
                .find(|category| category.id == id)
            {
                mutate(category);
            }
        });
    }

    /// Sends the waiting edit now. One made against another server is dropped.
    pub(crate) fn flush(&mut self, cx: &mut Context<Self>) {
        self.timer = None;
        let Some((config, target)) = self.pending.take() else {
            return;
        };
        // Close and quit flush from inside a Workspace update, so this checks
        // only the page's own target; the Workspace observer retires it on a
        // switch.
        if !same_target(self.target.as_ref(), Some(&target)) || self.writes.closing() {
            return;
        }
        self.in_flight += 1;
        let client = target.client.clone();
        let (id, receipt) =
            self.writes.submit(
                &target,
                async move { client.save_routing_config(&config).await },
            );
        let completion = cx.spawn(async move |this, cx| {
            let result = receipt.await.ok();
            let _ = this.update(cx, |this, cx| {
                this.writes.finish(id);
                if !this.current(&target, cx) {
                    return;
                }
                this.in_flight = this.in_flight.saturating_sub(1);
                match result {
                    Some(Ok(state)) => {
                        this.save_failed = false;
                        this.adopt(&target, state, cx);
                    }
                    _ => this.save_failed = true,
                }
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    /// Sends the kept draft again after a failed save.
    fn retry(&mut self, cx: &mut Context<Self>) {
        if let (Some(draft), Some(target)) = (self.draft.clone(), self.target.clone()) {
            self.pending = Some((draft, target));
            self.flush(cx);
        }
    }

    fn add_category(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let name = self.new_name.read(cx).value().trim().to_owned();
        let Some(draft) = &self.draft else {
            return;
        };
        if name.is_empty() || !self.editable() {
            return;
        }
        let base = Some(slugify(&name))
            .filter(|slug| !slug.is_empty())
            .unwrap_or_else(|| {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |elapsed| elapsed.as_millis());
                format!("category-{now}")
            });
        let mut id = base.clone();
        let mut counter = 2;
        while draft.categories.iter().any(|category| category.id == id) {
            id = format!("{base}-{counter}");
            counter += 1;
        }
        let category = RoutingCategory {
            id: id.clone(),
            builtin: false,
            enabled: true,
            name,
            description: String::new(),
            model: None,
            variant: None,
            agent: None,
        };
        self.update(cx, |config| config.categories.push(category));
        self.new_name
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.expanded = Some(id);
    }

    fn reset_category(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(builtin) = self.builtin(id) else {
            return;
        };
        self.update_category(id, cx, |category| {
            category.name = builtin.name;
            category.description = builtin.description;
            category.model = None;
            category.variant = None;
            category.agent = None;
            category.enabled = true;
        });
        self.sync_editor = true;
    }

    fn restore_category(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(builtin) = self.builtin(id) else {
            return;
        };
        self.update(cx, |config| {
            config.categories.push(RoutingCategory {
                id: builtin.id,
                builtin: true,
                enabled: true,
                name: builtin.name,
                description: builtin.description,
                model: None,
                variant: None,
                agent: None,
            })
        });
    }

    fn remove_category(&mut self, id: &str, cx: &mut Context<Self>) {
        self.update(cx, |config| {
            config.categories.retain(|category| category.id != id)
        });
    }

    fn builtin(&self, id: &str) -> Option<openchamber_native_transport::routing::BuiltinCategory> {
        self.state
            .as_ref()?
            .builtins
            .iter()
            .find(|builtin| builtin.id == id)
            .cloned()
    }

    fn toggle(&mut self, id: &str, cx: &mut Context<Self>) {
        self.expanded = (self.expanded.as_deref() != Some(id)).then(|| id.to_owned());
        cx.notify();
    }

    pub(crate) fn prepare_close(&mut self, cx: &mut Context<Self>) {
        self.flush(cx);
    }

    pub(crate) fn take_pending_write(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Option<tokio::sync::oneshot::Receiver<()>> {
        let pending = self.writes.take_pending_write();
        cx.notify();
        pending
    }

    pub(crate) fn has_failed_writes(&self) -> bool {
        self.save_failed
    }

    pub(crate) fn cancel_close(&mut self, cx: &mut Context<Self>) {
        self.writes.cancel_close();
        cx.notify();
    }

    pub(crate) fn take_quit_write(&mut self, cx: &mut Context<Self>) -> Option<Task<()>> {
        self.flush(cx);
        self.writes.take_quit_write(self.network.take(), cx)
    }

    pub(crate) fn reveal(&mut self, item: &str, window: &mut Window, cx: &mut Context<Self>) {
        let index = match item {
            "routing.enabled" => ENABLED,
            "routing.preserve-cache" => PRESERVE_CACHE,
            "routing.fallback-model" => FALLBACK_MODEL,
            "routing.add-category" => ADD_CATEGORY,
            _ => return,
        };
        cx.on_next_frame(window, move |this, window, cx| {
            this.anchors[index].scroll_to(window, cx);
            if index == ADD_CATEGORY {
                this.new_name
                    .update(cx, |input, cx| input.focus(window, cx));
            }
        });
    }

    /// The models the current directory offers, as the reference's
    /// `ModelSelector` lists them.
    fn catalog(&self, cx: &App) -> (Vec<CatalogProvider>, Vec<(String, Option<String>)>) {
        let Some(owner) = self.owner.upgrade() else {
            return Default::default();
        };
        let workspace = owner.read(cx);
        let Some(catalog) = workspace
            .config_directory()
            .and_then(|directory| workspace.send_catalog.directory(&directory))
        else {
            return Default::default();
        };
        let agents = catalog
            .agents
            .ready()
            .into_iter()
            .flatten()
            .filter(|agent| {
                !agent.hidden
                    && matches!(agent.mode, None | Some(AgentMode::Primary | AgentMode::All))
            })
            .map(|agent| (agent.name.clone(), agent.display_name.clone()))
            .collect();
        (
            catalog.providers.ready().cloned().unwrap_or_default(),
            agents,
        )
    }

    fn variants(providers: &[CatalogProvider], model: Option<&ModelRef>) -> Vec<String> {
        let Some(model) = model else {
            return Vec::new();
        };
        providers
            .iter()
            .find(|provider| provider.id == model.provider_id)
            .and_then(|provider| {
                provider
                    .models
                    .iter()
                    .find(|entry| entry.id == model.model_id)
            })
            .map(|entry| entry.variants.clone())
            .unwrap_or_default()
    }

    fn model_choices(providers: &[CatalogProvider], current: Option<&ModelRef>) -> Vec<Choice> {
        let mut choices: Vec<Choice> = providers
            .iter()
            .flat_map(|provider| {
                let provider_name = provider.name.clone().unwrap_or_else(|| provider.id.clone());
                provider.models.iter().map(move |model| Choice {
                    value: format!("{}/{}", provider.id, model.id),
                    label: format!(
                        "{provider_name} / {}",
                        model.name.as_deref().unwrap_or(&model.id)
                    )
                    .into(),
                })
            })
            .collect();
        if let Some(current) = current.map(model_value)
            && !choices.iter().any(|choice| choice.value == current)
        {
            choices.push(Choice {
                label: current.clone().into(),
                value: current,
            });
        }
        choices
    }

    fn variant_choices(variants: &[String], cx: &App) -> Vec<Choice> {
        std::iter::once(Choice {
            value: String::new(),
            label: locale::strings(cx).get("settings.routing.thinking.default"),
        })
        .chain(variants.iter().map(|variant| Choice {
            value: variant.clone(),
            label: variant_label(variant).into(),
        }))
        .collect()
    }

    fn open_editor(
        &mut self,
        category: &RoutingCategory,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let id = category.id.clone();
        let name = cx.new(|cx| {
            let mut state = InputState::new(window, cx);
            state.set_value(category.name.clone(), window, cx);
            state
        });
        let description = cx.new(|cx| {
            let mut state = TextareaState::new(window, cx).auto_grow(5, 12);
            state.set_value(category.description.clone(), window, cx);
            state
        });
        let (model, agent, variant) = (picker(window, cx), picker(window, cx), picker(window, cx));
        let subscriptions = vec![
            cx.subscribe_in(&name, window, {
                let id = id.clone();
                move |this, input, event, window, cx| {
                    if matches!(event, InputEvent::Change) {
                        let mut value = input.read(cx).value().to_string();
                        if value.chars().count() > 60 {
                            value = value.chars().take(60).collect();
                            let shown = value.clone();
                            input.update(cx, |input, cx| input.set_value(shown, window, cx));
                        }
                        this.update_category(&id, cx, |category| category.name = value);
                    }
                }
            }),
            cx.subscribe_in(&description, window, {
                let id = id.clone();
                move |this, input, event, window, cx| {
                    if matches!(event, InputEvent::Change) {
                        let mut value = input.read(cx).value().to_string();
                        if value.chars().count() > 2000 {
                            value = value.chars().take(2000).collect();
                            let shown = value.clone();
                            input.update(cx, |input, cx| input.set_value(shown, window, cx));
                        }
                        this.update_category(&id, cx, |category| category.description = value);
                    }
                }
            }),
            cx.subscribe_in(&model, window, {
                let id = id.clone();
                move |this, _, event, _, cx| {
                    if let SelectEvent::Confirm(Some(value)) = event
                        && let Some(model) = parse_model(value)
                    {
                        this.update_category(&id, cx, |category| {
                            category.model = Some(model);
                            category.variant = None;
                        });
                    }
                }
            }),
            cx.subscribe_in(&agent, window, {
                let id = id.clone();
                move |this, _, event, _, cx| {
                    if let SelectEvent::Confirm(Some(value)) = event {
                        let agent = (!value.is_empty()).then(|| value.clone());
                        this.update_category(&id, cx, |category| category.agent = agent);
                    }
                }
            }),
            cx.subscribe_in(&variant, window, {
                let id = id.clone();
                move |this, _, event, _, cx| {
                    if let SelectEvent::Confirm(Some(value)) = event {
                        let variant = (!value.is_empty()).then(|| value.clone());
                        this.update_category(&id, cx, |category| category.variant = variant);
                    }
                }
            }),
        ];
        self.editor = Some(CategoryEditor {
            id,
            name,
            description,
            model,
            agent,
            variant,
            _subscriptions: subscriptions,
        });
    }

    fn readiness_text(&self, draft: &RoutingConfig, cx: &App) -> SharedString {
        let enabled = draft
            .categories
            .iter()
            .filter(|category| category.enabled)
            .count();
        let key = if !draft.enabled {
            "settings.routing.status.disabled"
        } else if draft.fallback.is_none() {
            "settings.routing.status.noFallback"
        } else if enabled < 2 {
            "settings.routing.status.tooFewCategories"
        } else if self.state.as_ref().is_some_and(|state| state.auto_ready) {
            "settings.routing.status.ready"
        } else {
            "settings.routing.status.notReady"
        };
        locale::strings(cx).get(key)
    }

    /// `JevAccessNote`, without its link: native has no Classification
    /// providers page to open.
    fn jev_note(&self, state: &RoutingState, cx: &App) -> AnyElement {
        let strings = locale::strings(cx);
        let enterprise = state.enterprise_mode
            || self
                .owner
                .upgrade()
                .is_some_and(|owner| owner.read(cx).enterprise.enterprise_mode());
        let source = state.classifier.as_deref().and_then(|source| {
            Some(match source {
                "zen-promo" => "settings.classification.source.zenPromo.name",
                "zen-key" => "settings.classification.source.zenKey.name",
                "openrouter" => "settings.classification.source.openrouter.name",
                "vercel" => "settings.classification.source.vercel.name",
                "typesafe" => "settings.classification.source.typesafe.name",
                "custom" => "settings.classification.source.custom.name",
                _ => return None,
            })
        });
        let text = if enterprise && !state.jev_available {
            strings.get("settings.jevAccess.enterprise")
        } else if let (true, Some(source)) = (state.jev_available, source) {
            strings.format(
                "settings.jevAccess.via",
                &[("provider", strings.get(source).as_ref())],
            )
        } else {
            strings.get("settings.jevAccess.missing")
        };
        helper(text, cx)
    }

    fn stacked(
        label: SharedString,
        info: Option<SharedString>,
        item: &str,
        control: AnyElement,
        cx: &App,
    ) -> AnyElement {
        let direction = locale::strings(cx).direction();
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .flex_1()
            .min_w(px(220.0))
            .child(
                div()
                    .flex_row_from(direction)
                    .items_center()
                    .gap(px(6.0))
                    .child(label)
                    .children(info.map(|info| crate::settings_controls::info_hint(item, info, cx))),
            )
            .child(control)
            .into_any_element()
    }

    fn select(
        picker: &Picker,
        id: SharedString,
        label: SharedString,
        placeholder: Option<SharedString>,
        disabled: bool,
        width: Option<f32>,
    ) -> AnyElement {
        let mut select = Select::new(picker)
            .id(id)
            .accessibility_label(label)
            .disabled(disabled)
            .w_full()
            .h(gpui_kit::rems(2.0));
        if let Some(placeholder) = placeholder {
            select = select.placeholder(placeholder);
        }
        div()
            .key_context("SettingsPicker")
            .when_some(width, |row, width| row.w(px(width)).max_w_full())
            .when(width.is_none(), |row| row.w_full())
            .h(gpui_kit::rems(2.0))
            .child(select)
            .into_any_element()
    }

    fn category_row(
        &mut self,
        category: &RoutingCategory,
        providers: &[CatalogProvider],
        agents: &[(String, Option<String>)],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let expanded = self.expanded.as_deref() == Some(category.id.as_str());
        let editable = self.editable();
        let variants = Self::variants(providers, category.model.as_ref());
        let shown_variant = known_variant(category.variant.as_deref(), &variants);
        let model_label = match &category.model {
            Some(model) => match &shown_variant {
                Some(variant) => format!("{} / {variant}", model.model_id),
                None => model.model_id.clone(),
            },
            None => strings
                .get("settings.routing.model.useFallback")
                .to_string(),
        };
        let summary = std::iter::once(model_label)
            .chain(category.agent.clone().filter(|agent| !agent.is_empty()))
            .collect::<Vec<_>>()
            .join(" · ");
        let slug = category.id.replace(['.', ' '], "-");
        let toggle_id: SharedString = format!("routing-category-{slug}").into();
        let focus = focus_handle(&mut self.focus, &toggle_id, cx);
        let title = if category.name.is_empty() {
            category.id.clone()
        } else {
            category.name.clone()
        };
        let id = category.id.clone();
        let header = on_activate(
            div()
                .id(toggle_id.clone())
                .accessibility_id(toggle_id)
                .role(Role::Button)
                .aria_label(SharedString::from(title.clone()))
                .aria_expanded(expanded)
                .track_focus(&focus)
                .tab_index(0)
                .flex_1()
                .min_w_0()
                .flex_row_from(direction)
                .items_center()
                .gap(px(8.0))
                .px(px(4.0))
                .py(px(6.0))
                .rounded(px(6.0))
                .cursor_pointer()
                .hover(move |style| style.bg(palette.hover))
                .child(glyph_in(
                    if expanded {
                        "arrow-down-s"
                    } else {
                        "arrow-right-s"
                    },
                    16.0,
                    palette.muted_foreground,
                    direction,
                ))
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .truncate()
                        .child(title),
                )
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .css_text(0.8125, 1.25, cx)
                        .text_color(palette.muted_foreground)
                        .child(summary),
                ),
            cx,
            move |this, _, cx| this.toggle(&id, cx),
        )
        .test_support();
        let switch_id: SharedString = format!("routing-category-{slug}-enabled").into();
        let weak = cx.weak_entity();
        let id = category.id.clone();
        let switch = Switch::new(switch_id)
            .checked(category.enabled)
            .disabled(!editable)
            .accessibility_label(strings.format(
                "settings.routing.category.enabledAria",
                &[("name", &category.name)],
            ))
            .on_click(move |checked, _, cx| {
                let checked = *checked;
                let _ = weak.update(cx, |this, cx| {
                    this.update_category(&id, cx, |category| category.enabled = checked)
                });
            });
        let mut row = div()
            .py(px(4.0))
            .border_b_1()
            .border_color(palette.border)
            .when(!category.enabled, |row| row.opacity(0.6))
            .child(
                div()
                    .flex_row_from(direction)
                    .items_center()
                    .gap(px(8.0))
                    .child(header)
                    .child(switch),
            );
        if expanded {
            if self
                .editor
                .as_ref()
                .is_none_or(|editor| editor.id != category.id)
            {
                self.open_editor(category, window, cx);
            }
            let editor = self.editor.as_ref().expect("opened above");
            if std::mem::take(&mut self.sync_editor) {
                for (input, value) in [(&editor.name, &category.name)] {
                    if input.read(cx).value().as_ref() != value.as_str() {
                        let value = value.clone();
                        input.update(cx, |input, cx| input.set_value(value, window, cx));
                    }
                }
                if editor.description.read(cx).value().as_ref() != category.description.as_str() {
                    let value = category.description.clone();
                    editor
                        .description
                        .update(cx, |input, cx| input.set_value(value, window, cx));
                }
            }
            let mut agent_choices = vec![Choice {
                value: String::new(),
                label: strings.get("settings.commands.agentSelector.notSelected"),
            }];
            agent_choices.extend(agents.iter().map(|(name, display)| Choice {
                value: name.clone(),
                label: display.clone().unwrap_or_else(|| name.clone()).into(),
            }));
            let agent = category.agent.clone().unwrap_or_default();
            if !agent_choices.iter().any(|choice| choice.value == agent) {
                agent_choices.push(Choice {
                    label: agent.clone().into(),
                    value: agent.clone(),
                });
            }
            let (model_picker, agent_picker, variant_picker) = (
                editor.model.clone(),
                editor.agent.clone(),
                editor.variant.clone(),
            );
            let (name_input, description_input) = (editor.name.clone(), editor.description.clone());
            sync_picker(
                &model_picker,
                Self::model_choices(providers, category.model.as_ref()),
                &category.model.as_ref().map(model_value).unwrap_or_default(),
                window,
                cx,
            );
            sync_picker(&agent_picker, agent_choices, &agent, window, cx);
            sync_picker(
                &variant_picker,
                Self::variant_choices(&variants, cx),
                shown_variant.as_deref().unwrap_or_default(),
                window,
                cx,
            );
            let name_label = strings.get("settings.routing.category.name");
            let fields = div()
                .flex_row_from(direction)
                .flex_wrap()
                .gap(px(16.0))
                .child(Self::stacked(
                    name_label.clone(),
                    None,
                    "routing.category-name",
                    div()
                        .h(gpui_kit::rems(2.0))
                        .child(
                            Input::new(&name_input)
                                .id(SharedString::from(format!("routing-category-{slug}-name")))
                                .accessibility_id(format!("routing-category-{slug}-name"))
                                .aria_label(name_label)
                                .disabled(!editable)
                                .w_full()
                                .h(gpui_kit::rems(2.0)),
                        )
                        .into_any_element(),
                    cx,
                ))
                .child(Self::stacked(
                    strings.get("settings.routing.category.agent"),
                    Some(strings.get("settings.routing.category.agentInfo")),
                    "routing.category-agent",
                    Self::select(
                        &agent_picker,
                        format!("routing-category-{slug}-agent").into(),
                        strings.get("settings.routing.category.agent"),
                        None,
                        !editable,
                        None,
                    ),
                    cx,
                ))
                .child(Self::stacked(
                    strings.get("settings.routing.category.model"),
                    Some(strings.get("settings.routing.category.modelInfo")),
                    "routing.category-model",
                    Self::select(
                        &model_picker,
                        format!("routing-category-{slug}-model").into(),
                        strings.get("settings.routing.category.model"),
                        Some(strings.get("settings.routing.model.useFallback")),
                        !editable,
                        None,
                    ),
                    cx,
                ))
                .child(Self::stacked(
                    strings.get("settings.routing.category.thinking"),
                    None,
                    "routing.category-thinking",
                    Self::select(
                        &variant_picker,
                        format!("routing-category-{slug}-thinking").into(),
                        strings.get("settings.routing.category.thinking"),
                        None,
                        !editable || variants.is_empty(),
                        None,
                    ),
                    cx,
                ));
            let description_label = strings.get("settings.routing.category.description");
            let description = Self::stacked(
                description_label.clone(),
                Some(strings.get("settings.routing.category.descriptionInfo")),
                "routing.category-description",
                div()
                    .w_full()
                    .child(
                        Textarea::new(&description_input)
                            .accessibility_id(format!("routing-category-{slug}-description"))
                            .aria_label(description_label)
                            .disabled(!editable),
                    )
                    .into_any_element(),
                cx,
            );
            let id = category.id.clone();
            let reset = category.builtin.then(|| {
                let id = id.clone();
                button(
                    format!("routing-category-{slug}-reset").into(),
                    strings.get("settings.routing.category.reset"),
                    editable,
                    cx,
                    move |this, _, cx| this.reset_category(&id, cx),
                )
            });
            let remove = button(
                format!("routing-category-{slug}-remove").into(),
                strings.get("settings.routing.category.remove"),
                editable,
                cx,
                move |this, _, cx| this.remove_category(&id, cx),
            );
            row = row.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(16.0))
                    .px(px(4.0))
                    .pt(px(8.0))
                    .pb(px(16.0))
                    .child(fields)
                    .child(description)
                    .child(
                        div()
                            .flex_row_from(direction)
                            .flex_wrap()
                            .gap(px(8.0))
                            .children(reset)
                            .child(remove),
                    ),
            );
        }
        row.into_any_element()
    }
}

impl Render for RoutingPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let mut frame = page_frame("routing-settings-page", Page::Routing, &self.scroll, cx);
        if self.target.is_none() {
            return frame.child(helper(strings.get("common.unavailable"), cx));
        }
        if let Some(error) = self.load_error.clone() {
            frame = frame.child(load_failed(
                "routing-load-failed",
                strings.format("settings.routing.loadError", &[("error", &error)]),
                strings.get("desktopHostSwitcher.actions.retry"),
                cx,
                |this, cx| this.refresh(cx),
            ));
        }
        let (Some(state), Some(draft)) = (self.state.clone(), self.draft.clone()) else {
            return frame;
        };
        if !state.available {
            return frame.child(helper(strings.get("settings.routing.unavailable"), cx));
        }
        if self.save_failed {
            frame = frame.child(load_failed(
                "routing-save-failed",
                strings.get("settings.common.status.saveFailed"),
                strings.get("desktopHostSwitcher.actions.retry"),
                cx,
                |this, cx| this.retry(cx),
            ));
        }
        let editable = self.editable();
        let (providers, agents) = self.catalog(cx);

        let enabled_id: SharedString = "routing-enabled".into();
        let focus = focus_handle(&mut self.focus, &enabled_id, cx);
        let mut toggles = vec![
            div()
                .flex_row_from(direction)
                .items_center()
                .gap(px(6.0))
                .id("routing-enabled-row")
                .anchor_scroll(Some(self.anchors[ENABLED].clone()))
                .child(checkbox_row(
                    enabled_id,
                    strings.get("settings.routing.auto.enable"),
                    strings.get("settings.routing.auto.enable"),
                    draft.enabled,
                    editable,
                    &focus,
                    None,
                    cx,
                    |this: &mut Self, checked, _, cx| {
                        this.update(cx, |config| config.enabled = checked)
                    },
                ))
                .child(crate::settings_controls::info_hint(
                    "routing.enabled",
                    strings.get("settings.routing.auto.enableInfo"),
                    cx,
                ))
                .into_any_element(),
        ];
        if let Some(preserve) = draft.preserve_cache {
            let id: SharedString = "routing-preserve-cache".into();
            let focus = focus_handle(&mut self.focus, &id, cx);
            toggles.push(
                div()
                    .flex_row_from(direction)
                    .items_center()
                    .gap(px(6.0))
                    .id("routing-preserve-cache-row")
                    .anchor_scroll(Some(self.anchors[PRESERVE_CACHE].clone()))
                    .child(checkbox_row(
                        id,
                        strings.get("settings.routing.auto.preserveCache"),
                        strings.get("settings.routing.auto.preserveCache"),
                        preserve,
                        editable,
                        &focus,
                        None,
                        cx,
                        |this: &mut Self, checked, _, cx| {
                            this.update(cx, |config| config.preserve_cache = Some(checked))
                        },
                    ))
                    .child(crate::settings_controls::info_hint(
                        "routing.preserve-cache",
                        strings.get("settings.routing.auto.preserveCacheInfo"),
                        cx,
                    ))
                    .into_any_element(),
            );
        }
        let fallback = draft.fallback.as_ref();
        let fallback_variants =
            Self::variants(&providers, fallback.map(|fallback| &fallback.model));
        sync_picker(
            &self.fallback_model,
            Self::model_choices(&providers, fallback.map(|fallback| &fallback.model)),
            &fallback
                .map(|fallback| model_value(&fallback.model))
                .unwrap_or_default(),
            window,
            cx,
        );
        sync_picker(
            &self.fallback_variant,
            Self::variant_choices(&fallback_variants, cx),
            known_variant(
                fallback.and_then(|fallback| fallback.variant.as_deref()),
                &fallback_variants,
            )
            .as_deref()
            .unwrap_or_default(),
            window,
            cx,
        );
        let mut auto_rows = vec![self.jev_note(&state, cx)];
        auto_rows.extend(toggles);
        auto_rows.push(helper(self.readiness_text(&draft, cx), cx));
        auto_rows.push(field_row(
            "routing.fallback-model",
            strings.get("settings.routing.auto.fallbackModel"),
            Some(strings.get("settings.routing.auto.fallbackModelInfo")),
            Self::select(
                &self.fallback_model,
                "routing-fallback-model".into(),
                strings.get("settings.routing.auto.fallbackModel"),
                Some(strings.get("settings.routing.model.placeholder")),
                !editable,
                Some(280.0),
            ),
            Some(self.anchors[FALLBACK_MODEL].clone()),
            cx,
        ));
        auto_rows.push(field_row(
            "routing.fallback-thinking",
            strings.get("settings.routing.auto.fallbackThinking"),
            Some(strings.get("settings.routing.auto.fallbackThinkingInfo")),
            Self::select(
                &self.fallback_variant,
                "routing-fallback-thinking".into(),
                strings.get("settings.routing.auto.fallbackThinking"),
                None,
                !editable || fallback_variants.is_empty(),
                Some(280.0),
            ),
            None,
            cx,
        ));

        let mut category_rows = vec![helper(
            strings.get("settings.routing.categories.description"),
            cx,
        )];
        let mut list = div().border_t_1().border_color(palette.border);
        for category in &draft.categories {
            list = list.child(self.category_row(category, &providers, &agents, window, cx));
        }
        if self
            .expanded
            .as_ref()
            .is_none_or(|id| !draft.categories.iter().any(|category| &category.id == id))
        {
            self.editor = None;
        }
        category_rows.push(list.into_any_element());
        let removed: Vec<_> = state
            .builtins
            .iter()
            .filter(|builtin| {
                !draft
                    .categories
                    .iter()
                    .any(|category| category.id == builtin.id)
            })
            .cloned()
            .collect();
        if !removed.is_empty() {
            let mut restore = div().flex_row_from(direction).flex_wrap().gap(px(8.0));
            for builtin in removed {
                let id = builtin.id.clone();
                restore = restore.child(button(
                    format!("routing-restore-{}", builtin.id).into(),
                    strings.format(
                        "settings.routing.category.restore",
                        &[("name", &builtin.name)],
                    ),
                    editable,
                    cx,
                    move |this, _, cx| this.restore_category(&id, cx),
                ));
            }
            category_rows.push(restore.into_any_element());
        }
        let can_add = editable && !self.new_name.read(cx).value().trim().is_empty();
        let add_label = strings.get("settings.routing.categories.addLabel");
        let add = div()
            .flex_row_from(direction)
            .items_center()
            .gap(px(8.0))
            .child(
                div().w(px(220.0)).h(gpui_kit::rems(2.0)).child(
                    Input::new(&self.new_name)
                        .id("routing-new-category")
                        .accessibility_id("routing-new-category")
                        .aria_label(add_label.clone())
                        .disabled(!editable)
                        .w_full()
                        .h(gpui_kit::rems(2.0)),
                ),
            )
            .child(button(
                "routing-add-category".into(),
                strings.get("settings.routing.categories.add"),
                can_add,
                cx,
                |this, window, cx| this.add_category(window, cx),
            ))
            .into_any_element();
        category_rows.push(field_row(
            "routing.add-category",
            add_label,
            None,
            add,
            Some(self.anchors[ADD_CATEGORY].clone()),
            cx,
        ));

        frame
            .child(section_with_info(
                "settings.routing.auto.title",
                None,
                true,
                auto_rows,
                None,
                cx,
            ))
            .child(section_with_info(
                "settings.routing.categories.title",
                None,
                false,
                category_rows,
                None,
                cx,
            ))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use gpui_kit::TestAppContext;
    use gpui_kit::test::TestWindowExt;
    use openchamber_native_core::send_config::AutoRouting;
    use openchamber_native_transport::client::ServerSettings;
    use serde_json::{Value, json};

    use super::*;
    use crate::settings_test_server::{Server, open, settings, settle};

    fn category(id: &str, enabled: bool) -> Value {
        json!({"id": id, "builtin": true, "enabled": enabled, "name": id, "description": format!("{id} work"),
               "model": null, "variant": null, "agent": null})
    }

    fn state(config: &Value) -> Value {
        let enabled = config["categories"]
            .as_array()
            .expect("fixture")
            .iter()
            .filter(|category| category["enabled"] == true)
            .count();
        let ready = config["enabled"] == true && !config["fallback"].is_null() && enabled >= 2;
        json!({
            "available": true, "autoReady": ready, "jevAvailable": true, "enterpriseMode": false,
            "classification": {"effective": "zen-promo"},
            "config": config,
            "builtins": [{"id": "trivial", "name": "trivial", "description": "trivial work"},
                         {"id": "complex", "name": "complex", "description": "complex work"}],
        })
    }

    struct Fixture {
        server: Server,
        config: Arc<Mutex<Value>>,
        fail_reads: Arc<AtomicBool>,
        fail_saves: Arc<AtomicBool>,
    }

    fn fixture() -> Fixture {
        let config = Arc::new(Mutex::new(json!({
            "enabled": false,
            "fallback": {"model": {"providerID": "p", "modelID": "m"}, "variant": null},
            "minConfidence": 0.5,
            "preserveCache": true,
            "safetyNet": {"enabled": false, "threshold": 0.7},
            "categories": [category("trivial", true), category("complex", true)],
        })));
        let (fail_reads, fail_saves) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let (stored, reads, saves) = (
            Arc::clone(&config),
            Arc::clone(&fail_reads),
            Arc::clone(&fail_saves),
        );
        let server = Server::new(move |request| {
            if request.is("GET", "/api/routing") {
                if reads.load(Ordering::SeqCst) {
                    return (500, json!({"error": "routing store is broken"}));
                }
                return (200, state(&stored.lock().expect("fixture")));
            }
            if request.is("PUT", "/api/routing") {
                if saves.load(Ordering::SeqCst) {
                    return (400, json!({"error": "Invalid routing config"}));
                }
                let mut config = request.body["config"].clone();
                for category in config["categories"].as_array_mut().expect("fixture") {
                    let name = category["name"]
                        .as_str()
                        .expect("fixture")
                        .trim()
                        .to_owned();
                    category["name"] = json!(name);
                }
                *stored.lock().expect("fixture") = config.clone();
                return (200, state(&config));
            }
            (404, json!({"error": "not in this fixture"}))
        });
        Fixture {
            server,
            config,
            fail_reads,
            fail_saves,
        }
    }

    fn page(workspace: &Entity<Workspace>, cx: &TestAppContext) -> Entity<RoutingPage> {
        let settings = settings(workspace, cx);
        cx.read(|cx| settings.read(cx).routing.clone())
    }

    fn open_routing(
        fixture: &Fixture,
        cx: &mut TestAppContext,
    ) -> (
        gpui_kit::AnyWindowHandle,
        Entity<Workspace>,
        Entity<RoutingPage>,
    ) {
        let (window, workspace) = open(&fixture.server, Page::Routing, cx);
        let page = page(&workspace, cx);
        (window, workspace, page)
    }

    fn saves(fixture: &Fixture) -> Vec<Value> {
        fixture
            .server
            .writes()
            .into_iter()
            .filter(|request| request.is("PUT", "/api/routing"))
            .map(|request| request.body["config"].clone())
            .collect()
    }

    fn edit(
        window: gpui_kit::AnyWindowHandle,
        page: &Entity<RoutingPage>,
        cx: &mut TestAppContext,
        mutate: impl FnOnce(&mut RoutingConfig) + 'static,
    ) {
        page.update(cx, |page, cx| page.update(cx, mutate));
        cx.executor().advance_clock(SAVE_DEBOUNCE);
        settle(window, cx);
    }

    #[gpui_kit::test]
    fn routing_settings_load_and_an_edit_saves_the_whole_config_after_the_debounce(
        cx: &mut TestAppContext,
    ) {
        let fixture = fixture();
        let (window, workspace, page) = open_routing(&fixture, cx);
        cx.read(|cx| {
            let page = page.read(cx);
            assert!(!page.draft.as_ref().expect("loaded").enabled);
            assert_eq!(
                page.draft.as_ref().expect("fixture").preserve_cache,
                Some(true)
            );
        });
        page.update(cx, |page, cx| {
            page.update(cx, |config| config.enabled = true)
        });
        settle(window, cx);
        assert!(
            saves(&fixture).is_empty(),
            "nothing saves before the debounce"
        );
        cx.executor().advance_clock(SAVE_DEBOUNCE);
        settle(window, cx);
        let saves = saves(&fixture);
        assert_eq!(saves.len(), 1);
        assert_eq!(saves[0]["enabled"], true);
        assert_eq!(
            saves[0]["categories"].as_array().expect("fixture").len(),
            2,
            "the whole config is sent"
        );
        cx.read(|cx| {
            assert_eq!(
                workspace.read(cx).send_catalog.routing,
                AutoRouting::Ready,
                "the saved state sets the composer's readiness"
            );
            assert!(
                page.read(cx)
                    .readiness_text(page.read(cx).draft.as_ref().expect("fixture"), cx)
                    .contains("Ready")
            );
        });
    }

    #[gpui_kit::test]
    fn routing_settings_failed_read_shows_retry_and_never_an_empty_config(cx: &mut TestAppContext) {
        let fixture = fixture();
        fixture.fail_reads.store(true, Ordering::SeqCst);
        let (window, workspace, page) = open_routing(&fixture, cx);
        cx.read(|cx| {
            assert!(page.read(cx).draft.is_none());
            assert_eq!(
                page.read(cx).load_error.as_deref(),
                Some("routing store is broken")
            );
            assert_eq!(
                workspace.read(cx).send_catalog.routing,
                AutoRouting::Unknown,
                "a failed read invents no availability"
            );
        });
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.try_find("routing-load-failed-retry").is_some());
            assert!(window.try_find("routing-enabled").is_none());
        })
        .expect("fixture");
        page.update(cx, |page, cx| {
            page.update(cx, |config| config.enabled = true)
        });
        assert!(
            fixture.server.writes().is_empty(),
            "nothing edits before a read"
        );
        fixture.fail_reads.store(false, Ordering::SeqCst);
        cx.update_window(window, |_, window, cx| {
            window.click("routing-load-failed-retry", cx)
        })
        .expect("fixture");
        settle(window, cx);
        cx.read(|cx| {
            assert!(page.read(cx).draft.is_some());
            assert!(page.read(cx).load_error.is_none());
        });
    }

    #[gpui_kit::test]
    fn routing_settings_failed_save_keeps_the_edit_and_retry_sends_it(cx: &mut TestAppContext) {
        let fixture = fixture();
        let (window, workspace, page) = open_routing(&fixture, cx);
        fixture.fail_saves.store(true, Ordering::SeqCst);
        edit(window, &page, cx, |config| {
            config.categories[1].enabled = false
        });
        cx.read(|cx| {
            let page = page.read(cx);
            assert!(page.has_failed_writes());
            assert!(
                !page.draft.as_ref().expect("fixture").categories[1].enabled,
                "the edit stays"
            );
        });
        assert_eq!(
            fixture.config.lock().expect("fixture")["categories"][1]["enabled"],
            true
        );
        fixture.fail_saves.store(false, Ordering::SeqCst);
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            window.click("routing-save-failed-retry", cx);
        })
        .expect("fixture");
        settle(window, cx);
        assert_eq!(
            fixture.config.lock().expect("fixture")["categories"][1]["enabled"],
            false
        );
        cx.read(|cx| {
            assert!(!page.read(cx).has_failed_writes());
            let _ = workspace;
        });
    }

    #[gpui_kit::test]
    fn routing_settings_closing_the_window_sends_the_waiting_edit(cx: &mut TestAppContext) {
        let fixture = fixture();
        let (window, workspace, page) = open_routing(&fixture, cx);
        page.update(cx, |page, cx| {
            page.update(cx, |config| config.enabled = true)
        });
        // Close flushes from inside a Workspace update.
        cx.update_window(window, |_, window, cx| {
            workspace.update(cx, |workspace, cx| workspace.request_close(window, cx))
        })
        .expect("fixture");
        // The window is gone, so settle without rendering it.
        cx.executor().allow_parking();
        for _ in 0..20 {
            cx.run_until_parked();
            std::thread::sleep(Duration::from_millis(10));
        }
        let saves = saves(&fixture);
        assert_eq!(saves.len(), 1, "the edit is sent before the debounce ends");
        assert_eq!(saves[0]["enabled"], true);
    }

    #[gpui_kit::test]
    fn routing_settings_page_is_listed_only_while_routing_can_run(cx: &mut TestAppContext) {
        let fixture = fixture();
        let (window, workspace) = open(&fixture.server, Page::General, cx);
        let listed = |cx: &mut TestAppContext| {
            cx.update_window(window, |_, window, cx| {
                window.refresh();
                window.render_frame(cx);
                window.try_find("settings-nav-routing").is_some()
            })
            .expect("fixture")
        };
        assert!(
            !listed(cx),
            "a server that does not report routing has no page"
        );
        workspace.update(cx, |workspace, cx| {
            workspace.send_catalog.settings = Some(ServerSettings {
                routing_feature_available: Some(true),
                ..ServerSettings::default()
            });
            workspace.send_catalog.safety_net = true;
            cx.notify();
        });
        assert!(listed(cx));
        workspace.update(cx, |workspace, cx| {
            workspace.send_catalog.routing_enterprise = true;
            workspace.send_catalog.safety_net = false;
            cx.notify();
        });
        assert!(!listed(cx), "enterprise mode without Jev hides the page");
    }

    #[gpui_kit::test]
    fn routing_settings_runtime_switch_drops_the_pending_edit(cx: &mut TestAppContext) {
        use crate::settings_controls::tests::retarget;
        let first = fixture();
        let second = fixture();
        let (window, workspace, page) = open_routing(&first, cx);
        page.update(cx, |page, cx| {
            page.update(cx, |config| config.enabled = true)
        });
        retarget(&workspace, &second.server, cx);
        settle(window, cx);
        cx.executor().advance_clock(SAVE_DEBOUNCE);
        settle(window, cx);
        assert!(
            saves(&first).is_empty(),
            "an edit is never sent after the switch"
        );
        assert!(saves(&second).is_empty(), "nor to the new server");
        cx.read(|cx| {
            assert!(
                !page
                    .read(cx)
                    .draft
                    .as_ref()
                    .expect("second server's config")
                    .enabled
            );
        });
    }

    #[gpui_kit::test]
    fn routing_settings_categories_add_restore_and_trimmed_answers(cx: &mut TestAppContext) {
        let fixture = fixture();
        let (window, _workspace, page) = open_routing(&fixture, cx);
        cx.update_window(window, |_, window, cx| {
            page.update(cx, |page, cx| {
                page.new_name
                    .update(cx, |input, cx| input.set_value("Big Refactor ", window, cx));
                page.add_category(window, cx);
                page.new_name
                    .update(cx, |input, cx| input.set_value("big refactor", window, cx));
                page.add_category(window, cx);
            });
        })
        .expect("fixture");
        edit(window, &page, cx, |config| {
            config
                .categories
                .retain(|category| category.id != "trivial")
        });
        let saved = saves(&fixture).pop().expect("saved");
        let ids: Vec<_> = saved["categories"]
            .as_array()
            .expect("fixture")
            .iter()
            .map(|c| c["id"].clone())
            .collect();
        assert_eq!(
            ids,
            vec![
                json!("complex"),
                json!("big-refactor"),
                json!("big-refactor-2")
            ]
        );
        cx.read(|cx| {
            let draft = page.read(cx).draft.clone().expect("fixture");
            assert_eq!(
                draft.categories[1].name, "Big Refactor",
                "the trimmed answer is adopted"
            );
        });
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.try_find("routing-restore-trivial").is_some());
        })
        .expect("fixture");
        page.update(cx, |page, cx| page.restore_category("trivial", cx));
        cx.read(|cx| {
            let draft = page.read(cx).draft.clone().expect("fixture");
            let restored = draft.categories.last().expect("fixture");
            assert_eq!((restored.id.as_str(), restored.builtin), ("trivial", true));
        });
    }

    #[gpui_kit::test]
    fn routing_settings_first_visit_prefills_the_session_default(cx: &mut TestAppContext) {
        let fixture = fixture();
        fixture.config.lock().expect("fixture")["fallback"] = Value::Null;
        let (window, workspace) = crate::workspace_tests::open(cx);
        cx.update_window(window, |_, window, cx| {
            workspace.update(cx, |workspace, cx| {
                let mut connection = crate::connection::Connection::new(
                    crate::connection::ServerConfig::for_endpoint(fixture.server.endpoint.clone()),
                )
                .expect("fixture");
                connection.client = Some(
                    openchamber_native_transport::client::ServerClient::new(
                        fixture.server.endpoint.clone(),
                        openchamber_native_transport::credential::Credential::None,
                    )
                    .expect("fixture"),
                );
                workspace.connection = Some(connection);
                workspace.send_catalog.settings = Some(ServerSettings {
                    default_model: Some("openai/gpt-x".into()),
                    default_variant: Some("high".into()),
                    ..ServerSettings::default()
                });
                workspace.show_settings(Some(Page::Routing), window, cx);
            });
        })
        .expect("fixture");
        settle(window, cx);
        cx.executor().advance_clock(SAVE_DEBOUNCE);
        settle(window, cx);
        assert_eq!(
            saves(&fixture)[0]["fallback"],
            json!({"model": {"providerID": "openai", "modelID": "gpt-x"}, "variant": "high"})
        );
    }

    #[test]
    fn routing_settings_helpers_follow_the_reference() {
        assert_eq!(slugify("  Big Refactor!! 2 "), "big-refactor-2");
        assert_eq!(slugify("日本"), "");
        assert_eq!(known_variant(Some("high"), &[]), Some("high".into()));
        assert_eq!(known_variant(Some("high"), &["low".into()]), None);
        assert_eq!(variant_label("high"), "High");
        assert_eq!(parse_model("a/b/c").expect("fixture").model_id, "b/c");
        assert!(parse_model("/b").is_none());
    }
}
