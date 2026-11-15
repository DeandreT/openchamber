//! Settings → Agents (`AgentsSidebar.tsx`, `AgentsPage.tsx`,
//! `AgentPermissionsEditor.tsx`): the agents of the current directory and one
//! agent's editor with its tool permissions.
//!
//! The editor works from the agent's own stored entry, never the resolved
//! catalog entry, so a save never writes built-in defaults or global rules
//! into the agent's file. An existing agent autosaves: chips, pickers and
//! swatches write at once, text writes when it loses focus, and only a
//! difference from the last saved form is sent. The permission rules are
//! their own request; a page save sends them first, and a failed rules write
//! stops the field write, as the reference's single autosave does. A new
//! agent exists only once Create confirms it.
//!
//! Each changed form is its own accepted write, run in order by
//! `SettingsWrites`, so an edit made during a write is already in custody on
//! close, quit and switch. An agent with a delete or rename queued takes no
//! save, so no write can recreate it behind the delete.

use std::collections::{HashMap, HashSet};

use gpui_kit::component::IndexPath;
use gpui_kit::component::WindowExt;
use gpui_kit::component::input::{
    InputEvent, InputState, NumberInputEvent, StepAction, TextareaState,
};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::searchable_list::{SearchableListItem, SearchableVec};
use gpui_kit::component::select::{SelectEvent, SelectState};
use gpui_kit::{
    App, AppContext, Context, Entity, FocusHandle, ScrollHandle, SharedString, Subscription, Task,
    WeakEntity, Window, px,
};
use openchamber_native_core::agent_permission::{
    PermissionEffect, PermissionModel, PermissionRule,
};
use openchamber_native_core::model_identifier::{
    ModelSelection, format_model_selection, parse_model_selection,
};
use openchamber_native_core::send_config::AgentMode;
use openchamber_native_transport::agents_config::{
    AgentChanges, AgentEntity, AgentEnvelope, AgentError, AgentScope, AgentSource, DisabledAgent,
    SettingsAgent,
};
use openchamber_native_transport::event::CatalogKind;
use serde_json::{Map, Value};

use crate::locale;
use crate::network::{Network, NetworkTask};
use crate::settings_controls::{Load, ServerTarget, SettingsWrites, confirm, same_target};
use crate::workspace::Workspace;

/// `COLOR_PRESETS`: the swatches an agent's colour offers.
pub(crate) const COLOR_PRESETS: [&str; 8] = [
    "#e5484d", "#f76b15", "#d6a312", "#30a46c", "#12a594", "#3e63dd", "#8e4ec6", "#d6409f",
];

/// The variant select's "model default" value.
const DEFAULT_VARIANT: &str = "__default";

/// Six-digit hex (`isHexColor`).
pub(crate) fn is_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
}

/// The colour the form shows for a stored value (`storedAgentColor`): empty
/// reads as automatic, as does the migrated placeholder.
fn stored_color(stored: Option<&str>) -> String {
    stored
        .map(str::trim)
        .filter(|value| is_hex_color(value) && !value.eq_ignore_ascii_case("#aaaaaa"))
        .map(str::to_lowercase)
        .unwrap_or_default()
}

/// The config name a typed name becomes: trimmed, whitespace runs as dashes.
pub(crate) fn agent_name(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join("-")
}

/// `base`, or `base-1`, `base-2`… when taken (`handleCreateNew`).
fn unique_name(base: &str, taken: impl Fn(&str) -> bool) -> String {
    let mut name = base.to_owned();
    let mut counter = 1;
    while taken(&name) {
        name = format!("{base}-{counter}");
        counter += 1;
    }
    name
}

/// `name-copy`, or `name-copy-2`… when taken (`handleDuplicateAgent`).
fn copy_name(base: &str, taken: impl Fn(&str) -> bool) -> String {
    let mut name = format!("{base}-copy");
    let mut number = 1;
    while taken(&name) {
        number += 1;
        name = format!("{base}-copy-{number}");
    }
    name
}

/// A numeric field's range (`NumberInput`'s props on the page).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct NumberSpec {
    pub min: f64,
    pub max: f64,
    pub step: f64,
    /// Where stepping starts from an empty field.
    pub fallback: f64,
}

pub(crate) const TEMPERATURE: NumberSpec = NumberSpec {
    min: 0.0,
    max: 2.0,
    step: 0.1,
    fallback: 0.7,
};
pub(crate) const TOP_P: NumberSpec = NumberSpec {
    min: 0.0,
    max: 1.0,
    step: 0.1,
    fallback: 0.9,
};
pub(crate) const STEPS: NumberSpec = NumberSpec {
    min: 1.0,
    max: 1000.0,
    step: 1.0,
    fallback: 20.0,
};

impl NumberSpec {
    /// Clamped and rounded to the step's decimals (`normalizeToStep`). A
    /// whole step rounds to a whole number, since `steps` is a count.
    pub(crate) fn normalize(self, value: f64) -> f64 {
        let clamped = value.clamp(self.min, self.max);
        let decimals = if self.step.fract() == 0.0 { 0 } else { 1 };
        let scale = 10_f64.powi(decimals);
        (clamped * scale).round() / scale
    }

    /// Typed text: `None` for empty, `Some(None)` for text that is no number.
    pub(crate) fn parse(self, text: &str) -> Option<Option<f64>> {
        let text = text.trim();
        if text.is_empty() {
            return None;
        }
        Some(
            text.parse::<f64>()
                .ok()
                .filter(|value| value.is_finite())
                .map(|value| self.normalize(value)),
        )
    }
}

pub(crate) fn number_text(value: Option<f64>) -> String {
    value.map(|value| value.to_string()).unwrap_or_default()
}

/// Everything the page writes into the agent's config file.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Form {
    pub description: String,
    pub mode: AgentMode,
    /// `provider/model`, or empty for no override.
    pub model: String,
    pub variant: String,
    pub steps: Option<f64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub system: String,
    /// Six-digit hex, or empty for the automatic theme colour.
    pub color: String,
}

impl Default for Form {
    fn default() -> Self {
        Self {
            description: String::new(),
            mode: AgentMode::Subagent,
            model: String::new(),
            variant: String::new(),
            steps: None,
            temperature: None,
            top_p: None,
            system: String::new(),
            color: String::new(),
        }
    }
}

fn split_model(model: Option<&str>) -> (String, String) {
    model
        .and_then(|model| parse_model_selection(model, None))
        .map(|selection| {
            (
                format!("{}/{}", selection.provider_id, selection.model_id),
                selection.variant.unwrap_or_default(),
            )
        })
        .unwrap_or_default()
}

impl Form {
    /// An existing agent's stored entry. A stored override often omits
    /// `mode` (built-in build and plan); the listed mode stands in, so an
    /// unrelated edit never writes `subagent`.
    pub(crate) fn of(entity: &AgentEntity, listed_mode: Option<AgentMode>) -> Self {
        let (model, variant) = split_model(entity.model.as_deref());
        Self {
            description: entity.description.clone().unwrap_or_default(),
            mode: entity.mode.or(listed_mode).unwrap_or(AgentMode::Subagent),
            model,
            variant,
            steps: entity.steps.map(|steps| steps as f64),
            temperature: entity.body_number("temperature"),
            top_p: entity.body_number("top_p"),
            system: entity.system.clone().unwrap_or_default(),
            color: stored_color(entity.color.as_deref()),
        }
    }

    /// The configuration a write sends (`buildConfig`). `request` is replaced
    /// whole, so its headers and the body keys the form does not own are
    /// carried from the stored entry.
    pub(crate) fn changes(
        &self,
        entity: &AgentEntity,
        saved_color: &str,
        draft: Option<&Draft>,
    ) -> AgentChanges {
        let model = parse_model_selection(self.model.trim(), None).and_then(|selection| {
            format_model_selection(&ModelSelection {
                variant: Some(self.variant.trim().to_owned()).filter(|v| !v.is_empty()),
                ..selection
            })
        });
        let stored = entity.request.as_ref();
        let mut body = stored
            .and_then(|request| request.get("body"))
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (key, value) in [("temperature", self.temperature), ("top_p", self.top_p)] {
            match value {
                Some(value) => {
                    body.insert(key.to_owned(), serde_json::json!(value));
                }
                None => {
                    body.remove(key);
                }
            }
        }
        let mut request = Map::new();
        if let Some(headers) = stored
            .and_then(|request| request.get("headers"))
            .filter(|headers| {
                headers
                    .as_object()
                    .is_some_and(|headers| !headers.is_empty())
            })
        {
            request.insert("headers".to_owned(), headers.clone());
        }
        if !body.is_empty() {
            request.insert("body".to_owned(), Value::Object(body));
        }
        let description = self.description.trim();
        let system = self.system.trim();
        AgentChanges {
            mode: Some(self.mode),
            description: (!description.is_empty()).then(|| description.to_owned()),
            model: Some(model),
            steps: Some(self.steps.map(|steps| steps as u64)),
            system: if system.is_empty() && draft.is_some() {
                None
            } else {
                Some((!system.is_empty()).then(|| system.to_owned()))
            },
            // Written only when it changed, so an untouched agent keeps what
            // its file holds; `None` removes the key.
            color: (self.color != saved_color)
                .then(|| (!self.color.is_empty()).then(|| self.color.clone())),
            hidden: draft.and_then(|draft| draft.hidden),
            disabled: None,
            request: Some((!request.is_empty()).then_some(Value::Object(request))),
            permissions: draft
                .filter(|draft| !draft.permissions.is_empty())
                .map(|draft| draft.permissions.clone()),
        }
    }
}

/// A new agent's draft (`AgentDraft`): what a duplicate carries beyond the
/// form.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Draft {
    pub scope: AgentScope,
    pub hidden: Option<bool>,
    pub permissions: Vec<PermissionRule>,
    pub form: Form,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Choice {
    pub value: String,
    pub label: SharedString,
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

pub(crate) type Picker = Entity<SelectState<SearchableVec<Choice>>>;

/// One numeric field: its text and the value the form holds.
/// Focuses one form field once its kind is known.
type FocusField = Box<dyn FnOnce(&mut Window, &mut App)>;

pub(crate) struct NumberField {
    pub input: Entity<InputState>,
    pub value: Option<f64>,
    pub spec: NumberSpec,
}

/// Where the open agent is defined, for the notes above the form.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Stored {
    pub legacy: bool,
    pub path: Option<String>,
    pub source: AgentSource,
}

/// The permissions section of an existing agent.
pub(crate) struct Permissions {
    pub load: Load<()>,
    pub global: Vec<PermissionRule>,
    /// What the agent's file holds; a save writes only a difference from it.
    pub baseline: PermissionModel,
    pub model: PermissionModel,
    pub expanded: HashSet<String>,
    /// One text field per pattern row, by tool.
    pub patterns: HashMap<String, Vec<Entity<InputState>>>,
    pub custom: Entity<InputState>,
    /// The servers the config files define; empty when unknown.
    pub mcp: Vec<String>,
    pub read: Option<Task<()>>,
    _subscriptions: Vec<Subscription>,
}

/// One open editor: a saved agent, or a draft Create has not confirmed.
pub(crate) struct Editor {
    pub generation: u64,
    /// The agent's name, or the draft's.
    pub name: String,
    /// `Some` for a new agent.
    pub draft: Option<Draft>,
    /// The stored entry. `Load::Loading` until it was read.
    pub entity: Load<AgentEntity>,
    /// What the file holds (`savedRef`); `None` until the entry was read.
    pub saved: Option<Form>,
    pub stored: Option<Stored>,
    pub mode: AgentMode,
    pub model: String,
    pub variant: String,
    pub color: String,
    /// The custom swatch was pressed and its hex field is open.
    pub custom_color: bool,
    pub scope: AgentScope,
    pub name_input: Entity<InputState>,
    pub description: Entity<TextareaState>,
    pub system: Entity<TextareaState>,
    pub variant_input: Entity<InputState>,
    pub hex: Entity<InputState>,
    pub numbers: [NumberField; 3],
    pub scope_picker: Picker,
    pub model_picker: Picker,
    pub variant_picker: Picker,
    /// What the pickers were last given, so a render resets them only when
    /// their options or selection moved.
    pub picker_applied: HashMap<&'static str, (Vec<String>, String)>,
    pub permissions: Option<Permissions>,
    /// The newest form already handed to `SettingsWrites` and not answered.
    pub submitted: Option<(Form, Option<PermissionModel>)>,
    /// Counts accepted saves; only the newest answer settles `submitted`.
    pub revision: u64,
    pub creating: bool,
    pub read: Option<Task<()>>,
    _subscriptions: Vec<Subscription>,
}

/// The rename dialog's state.
pub(crate) struct Rename {
    pub agent: String,
    pub scope: Option<AgentScope>,
    pub input: Entity<InputState>,
    _subscription: Subscription,
}

pub(crate) struct AgentsPage {
    pub(crate) owner: WeakEntity<Workspace>,
    pub(crate) network: Option<Network>,
    pub(crate) target: Option<ServerTarget>,
    pub(crate) directory: Option<String>,
    pub(crate) list: Load<Vec<SettingsAgent>>,
    /// A failed read keeps the previous list.
    pub(crate) disabled: Vec<DisabledAgent>,
    pub(crate) selected: Option<String>,
    pub(crate) editor: Option<Editor>,
    pub(crate) editor_generation: u64,
    pub(crate) read_revision: u64,
    pub(crate) read: Option<Task<()>>,
    pub(crate) writes: SettingsWrites,
    pub(crate) save_failed: bool,
    /// Agents with a delete or rename accepted and not answered.
    pub(crate) deleting: HashSet<String>,
    /// The agent whose enable or disable is in flight.
    pub(crate) toggling: Option<String>,
    pub(crate) shown: bool,
    pub(crate) retry_requested: bool,
    /// Retry of a failed entry or rules read, run by the next render.
    pub(crate) retry_entity: bool,
    pub(crate) retry_permissions: bool,
    /// Feedback of the last action, kept for tests.
    pub(crate) notice: Option<SharedString>,
    pub(crate) search: Option<(Entity<InputState>, Subscription)>,
    pub(crate) query: String,
    /// Collapsed subfolder groups, for this run.
    pub(crate) collapsed: HashSet<String>,
    pub(crate) rename: Option<Rename>,
    pub(crate) duplicate_read: Option<Task<()>>,
    pub(crate) list_scroll: ScrollHandle,
    pub(crate) scroll: ScrollHandle,
    pub(crate) focus: HashMap<SharedString, FocusHandle>,
    _subscriptions: Vec<Subscription>,
}

/// The directory agents are read for, as `getRequestDirectory` resolves it.
fn directory(owner: &WeakEntity<Workspace>, cx: &App) -> Option<String> {
    owner.upgrade()?.read(cx).config_directory()
}

/// What one accepted save reports.
enum SaveOutcome {
    Saved,
    PermissionsFailed,
    FieldsFailed,
}

impl AgentsPage {
    pub(crate) fn new(owner: WeakEntity<Workspace>, cx: &mut Context<Self>) -> Self {
        let mut subscriptions = Vec::new();
        if let Some(workspace) = owner.upgrade() {
            subscriptions.push(cx.observe(&workspace, |this, _, cx| {
                let target = ServerTarget::capture(&this.owner, this.network.as_ref(), cx);
                let moved = !same_target(this.target.as_ref(), target.as_ref())
                    || this.directory != directory(&this.owner, cx);
                if !moved {
                    return;
                }
                if this.shown {
                    this.refresh(cx);
                } else if this.target.is_some() {
                    // Hidden: the old owner's state is let go without a read.
                    this.retire();
                    this.target = None;
                    this.read = None;
                    cx.notify();
                }
            }));
        }
        Self {
            owner,
            network: Network::new().ok(),
            target: None,
            directory: None,
            list: Load::Loading,
            disabled: Vec::new(),
            selected: None,
            editor: None,
            editor_generation: 0,
            read_revision: 0,
            read: None,
            writes: SettingsWrites::default(),
            save_failed: false,
            deleting: HashSet::new(),
            toggling: None,
            shown: false,
            retry_requested: false,
            retry_entity: false,
            retry_permissions: false,
            notice: None,
            search: None,
            query: String::new(),
            collapsed: HashSet::new(),
            rename: None,
            duplicate_read: None,
            list_scroll: ScrollHandle::new(),
            scroll: ScrollHandle::new(),
            focus: HashMap::new(),
            _subscriptions: subscriptions,
        }
    }

    pub(crate) fn set_shown(&mut self, shown: bool, cx: &mut Context<Self>) {
        self.shown = shown;
        if shown {
            self.refresh(cx);
        }
    }

    /// Lets go of everything that belongs to the server and directory shown
    /// so far. Writes already accepted for it still run to their answer.
    fn retire(&mut self) {
        self.list = Load::Loading;
        self.disabled.clear();
        self.selected = None;
        self.editor = None;
        self.save_failed = false;
        self.deleting.clear();
        self.toggling = None;
        self.rename = None;
        self.duplicate_read = None;
    }

    /// Reads the list for the current server and directory.
    pub(crate) fn refresh(&mut self, cx: &mut Context<Self>) {
        let target = ServerTarget::capture(&self.owner, self.network.as_ref(), cx);
        let directory = directory(&self.owner, cx);
        if !same_target(self.target.as_ref(), target.as_ref()) || self.directory != directory {
            // Another server's or project's agents never carry over.
            self.retire();
        }
        self.target = target;
        self.directory = directory;
        if self.list == Load::Failed {
            self.list = Load::Loading;
        }
        self.read_list(cx);
    }

    /// Reads the agents and the disabled ones. A list already shown stays
    /// through a failed reread; a first read fails visibly and never shows as
    /// an empty list. A failed disabled read keeps the previous one.
    pub(crate) fn read_list(&mut self, cx: &mut Context<Self>) {
        let Some(target) = self.target.clone() else {
            self.read = None;
            cx.notify();
            return;
        };
        let directory = self.directory.clone();
        self.read_revision += 1;
        let revision = self.read_revision;
        let client = target.client;
        let reading = NetworkTask::spawn_on(&target.network, async move {
            tokio::join!(
                client.settings_agents(directory.as_deref()),
                client.disabled_agents(directory.as_deref())
            )
        });
        self.read = Some(cx.spawn(async move |this, cx| {
            let result = reading.await;
            let _ = this.update(cx, |this, cx| {
                if this.read_revision != revision {
                    return;
                }
                this.read = None;
                let Some((agents, disabled)) = result else {
                    if this.list.ready().is_none() {
                        this.list = Load::Failed;
                    }
                    cx.notify();
                    return;
                };
                if let Ok(disabled) = disabled {
                    this.disabled = disabled;
                }
                match agents {
                    Ok(agents) => this.list = Load::Ready(agents),
                    Err(_) if this.list.ready().is_some() => {}
                    Err(_) => this.list = Load::Failed,
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    pub(crate) fn agents(&self) -> &[SettingsAgent] {
        self.list.ready().map_or(&[], Vec::as_slice)
    }

    pub(crate) fn agent(&self, name: &str) -> Option<&SettingsAgent> {
        self.agents().iter().find(|agent| agent.entry.name == name)
    }

    /// Agents Settings lists: manageable and not switched off by a file.
    pub(crate) fn manageable(&self) -> Vec<&SettingsAgent> {
        self.agents()
            .iter()
            .filter(|agent| {
                agent.is_manageable()
                    && !self
                        .disabled
                        .iter()
                        .any(|disabled| disabled.name == agent.entry.name)
            })
            .collect()
    }

    /// Whether the agent may be switched off: never the last one a chat can
    /// run as, so the composer keeps one.
    pub(crate) fn can_disable(&self, agent: &SettingsAgent) -> bool {
        let selectable = self
            .agents()
            .iter()
            .filter(|agent| agent.is_selectable_primary())
            .count();
        !(agent.is_selectable_primary() && selectable <= 1)
    }

    pub(crate) fn toast(
        &mut self,
        text: SharedString,
        success: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.notice = Some(text.clone());
        let notification = if success {
            Notification::success(text)
        } else {
            Notification::error(text)
        };
        window.push_notification(notification, cx);
    }

    /// Whether a completion still belongs to the connection and directory
    /// that started it.
    fn current(&self, target: &ServerTarget, directory: &Option<String>, cx: &App) -> bool {
        same_target(self.target.as_ref(), Some(target))
            && same_target(
                ServerTarget::capture(&self.owner, self.network.as_ref(), cx).as_ref(),
                Some(target),
            )
            && &self.directory == directory
    }

    /// The composer's agent catalog follows a confirmed change.
    fn refresh_catalog(&self, cx: &mut Context<Self>) {
        let directory = self.directory.clone();
        if let Some(owner) = self.owner.upgrade() {
            cx.defer(move |cx| {
                owner.update(cx, |workspace, cx| {
                    workspace.refresh_send_catalog(CatalogKind::Agent, directory.as_deref(), cx)
                });
            });
        }
    }

    // --- The editor ---

    /// The form as the controls hold it.
    pub(crate) fn form(&self, cx: &App) -> Option<Form> {
        let editor = self.editor.as_ref()?;
        Some(Form {
            description: editor.description.read(cx).value().to_string(),
            mode: editor.mode,
            model: editor.model.clone(),
            variant: editor.variant.clone(),
            steps: editor.numbers[2].value,
            temperature: editor.numbers[0].value,
            top_p: editor.numbers[1].value,
            system: editor.system.read(cx).value().to_string(),
            color: editor.color.clone(),
        })
    }

    /// `handleCreateNew`: a draft named `new-agent` (or the next free name).
    pub(crate) fn create_new(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.list.ready().is_none() {
            return;
        }
        self.request_save(window, cx);
        let name = unique_name("new-agent", |name| self.agent(name).is_some());
        self.open_editor(name, Some(Draft::default()), window, cx);
    }

    pub(crate) fn select(&mut self, name: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected.as_deref() == Some(name)
            && self
                .editor
                .as_ref()
                .is_some_and(|editor| editor.draft.is_none())
        {
            return;
        }
        if self.agent(name).is_none() {
            return;
        }
        // Text still focused in the editor being left is committed first.
        self.request_save(window, cx);
        self.open_editor(name.to_owned(), None, window, cx);
    }

    fn open_editor(
        &mut self,
        name: String,
        draft: Option<Draft>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let strings = locale::strings(cx).clone();
        let form = draft
            .as_ref()
            .map(|draft| draft.form.clone())
            .unwrap_or_default();
        let input = |value: &str,
                     placeholder: SharedString,
                     window: &mut Window,
                     cx: &mut Context<Self>| {
            let value = value.to_owned();
            cx.new(|cx| {
                let mut state = InputState::new(window, cx);
                state.set_placeholder(placeholder, window, cx);
                state.set_value(value, window, cx);
                state
            })
        };
        let name_input = input(
            &name,
            strings.get("settings.agents.page.field.agentNamePlaceholder"),
            window,
            cx,
        );
        let variant_input = input(
            &form.variant,
            strings.get("settings.agents.page.field.variantPlaceholder"),
            window,
            cx,
        );
        let hex = input(&form.color, "#RRGGBB".into(), window, cx);
        let textarea = |value: &str,
                        rows: (usize, usize),
                        placeholder: SharedString,
                        window: &mut Window,
                        cx: &mut Context<Self>| {
            let value = value.to_owned();
            cx.new(|cx| {
                let mut state = TextareaState::new(window, cx)
                    .auto_grow(rows.0, rows.1)
                    .placeholder(placeholder);
                state.set_value(value, window, cx);
                state
            })
        };
        let description = textarea(
            &form.description,
            (2, 6),
            strings.get("settings.agents.page.field.descriptionPlaceholder"),
            window,
            cx,
        );
        let system = textarea(
            &form.system,
            (8, 30),
            strings.get("settings.agents.page.field.systemPromptPlaceholder"),
            window,
            cx,
        );
        let number =
            |value: Option<f64>, spec: NumberSpec, window: &mut Window, cx: &mut Context<Self>| {
                let text = number_text(value);
                let input = cx.new(|cx| {
                    let mut state = InputState::new(window, cx);
                    // Steps are handled here, so they start from the fallback.
                    state.set_step(None, window, cx);
                    state.set_placeholder("—", window, cx);
                    state.set_value(text, window, cx);
                    state
                });
                NumberField { input, value, spec }
            };
        let numbers = [
            number(form.temperature, TEMPERATURE, window, cx),
            number(form.top_p, TOP_P, window, cx),
            number(form.steps, STEPS, window, cx),
        ];
        let picker =
            |choices: Vec<Choice>, window: &mut Window, cx: &mut Context<Self>| -> Picker {
                cx.new(|cx| {
                    SelectState::new(
                        SearchableVec::new(choices),
                        Some(IndexPath::new(0)),
                        window,
                        cx,
                    )
                })
            };
        let scope_picker = picker(
            vec![
                Choice {
                    value: "user".into(),
                    label: strings.get("settings.common.scope.global"),
                },
                Choice {
                    value: "project".into(),
                    label: strings.get("settings.common.scope.project"),
                },
            ],
            window,
            cx,
        );
        scope_picker.update(cx, |picker, cx| {
            let value = draft.as_ref().map_or(AgentScope::User, |draft| draft.scope);
            picker.set_selected_value(&value.as_str().to_owned(), window, cx);
        });
        let model_picker: Picker = cx.new(|cx| {
            SelectState::new(
                SearchableVec::new(Vec::new()),
                Some(IndexPath::new(0)),
                window,
                cx,
            )
            .searchable(true)
        });
        let variant_picker = picker(Vec::new(), window, cx);
        let mut subscriptions =
            vec![
                cx.subscribe_in(&name_input, window, |_, _, _: &InputEvent, _, cx| {
                    cx.notify()
                }),
            ];
        for text in [&description, &system] {
            subscriptions.push(cx.subscribe_in(text, window, |this, _, event, window, cx| {
                if matches!(event, InputEvent::Blur) {
                    this.request_save(window, cx);
                }
                cx.notify();
            }));
        }
        subscriptions.push(cx.subscribe_in(
            &variant_input,
            window,
            |this, input, event, window, cx| {
                if let Some(editor) = &mut this.editor {
                    editor.variant = input.read(cx).value().to_string();
                }
                if matches!(event, InputEvent::Blur) {
                    this.request_save(window, cx);
                }
                cx.notify();
            },
        ));
        subscriptions.push(
            cx.subscribe_in(&hex, window, |this, input, event, window, cx| {
                if matches!(event, InputEvent::Blur | InputEvent::PressEnter { .. }) {
                    let draft = input.read(cx).value().trim().to_owned();
                    if draft.is_empty() || is_hex_color(&draft) {
                        this.set_color(draft.to_lowercase(), window, cx);
                    }
                }
                cx.notify();
            }),
        );
        for (index, number) in numbers.iter().enumerate() {
            let field = number.input.clone();
            subscriptions.push(cx.subscribe_in(
                &field,
                window,
                move |this, _, event: &InputEvent, window, cx| {
                    this.number_event(index, event, window, cx)
                },
            ));
            subscriptions.push(cx.subscribe_in(
                &field,
                window,
                move |this, _, event: &NumberInputEvent, window, cx| {
                    let NumberInputEvent::Step(action) = event;
                    this.step_number(index, *action, window, cx);
                },
            ));
        }
        subscriptions.push(
            cx.subscribe_in(&scope_picker, window, |this, _, event, _, cx| {
                if let SelectEvent::Confirm(Some(value)) = event
                    && let Some(editor) = &mut this.editor
                {
                    editor.scope = if value == "project" {
                        AgentScope::Project
                    } else {
                        AgentScope::User
                    };
                    cx.notify();
                }
            }),
        );
        subscriptions.push(
            cx.subscribe_in(&model_picker, window, |this, _, event, window, cx| {
                if let SelectEvent::Confirm(Some(value)) = event {
                    this.set_model(value.clone(), window, cx);
                }
            }),
        );
        subscriptions.push(cx.subscribe_in(
            &variant_picker,
            window,
            |this, _, event, window, cx| {
                if let SelectEvent::Confirm(Some(value)) = event {
                    let variant = if value == DEFAULT_VARIANT {
                        String::new()
                    } else {
                        value.clone()
                    };
                    this.set_variant(variant, window, cx);
                }
            },
        ));
        let is_new = draft.is_some();
        self.editor_generation += 1;
        self.save_failed = false;
        self.selected = Some(name.clone());
        self.editor = Some(Editor {
            generation: self.editor_generation,
            name,
            entity: if is_new {
                Load::Ready(AgentEntity::default())
            } else {
                Load::Loading
            },
            saved: is_new.then(|| form.clone()),
            stored: None,
            mode: form.mode,
            model: form.model.clone(),
            variant: form.variant.clone(),
            color: form.color.clone(),
            custom_color: false,
            scope: draft.as_ref().map_or(AgentScope::User, |draft| draft.scope),
            draft,
            name_input,
            description,
            system,
            variant_input,
            hex,
            numbers,
            scope_picker,
            model_picker,
            variant_picker,
            picker_applied: HashMap::new(),
            permissions: None,
            submitted: None,
            revision: 0,
            creating: false,
            read: None,
            _subscriptions: subscriptions,
        });
        self.scroll.set_offset(gpui_kit::point(px(0.0), px(0.0)));
        if !is_new {
            self.read_entity(window, cx);
            self.read_permissions(window, cx);
        }
        cx.notify();
    }

    /// Reads the open agent's stored entry. The form takes it unless the user
    /// edited it since the last save: a refresh can carry an older write
    /// while the next edit is still being typed.
    pub(crate) fn read_entity(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.target.clone() else {
            return;
        };
        let Some(editor) = &mut self.editor else {
            return;
        };
        if editor.draft.is_some() {
            return;
        }
        let (generation, name) = (editor.generation, editor.name.clone());
        let directory = self.directory.clone();
        let client = target.client.clone();
        let reading = NetworkTask::spawn_on(&target.network, async move {
            client.agent_entity(&name, directory.as_deref()).await
        });
        editor.read = Some(cx.spawn_in(window, async move |this, cx| {
            let result = reading.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let listed_mode = this
                    .editor
                    .as_ref()
                    .and_then(|editor| this.agent(&editor.name))
                    .and_then(|agent| agent.entry.mode);
                let current = this.form(cx);
                let Some(editor) = this
                    .editor
                    .as_mut()
                    .filter(|editor| editor.generation == generation)
                else {
                    return;
                };
                editor.read = None;
                match result {
                    Some(Ok(envelope)) => {
                        let AgentEnvelope {
                            source,
                            path,
                            legacy,
                            config,
                            ..
                        } = envelope;
                        editor.stored = Some(Stored {
                            legacy,
                            path,
                            source,
                        });
                        let next = Form::of(&config, listed_mode);
                        let dirty = editor
                            .saved
                            .as_ref()
                            .is_some_and(|saved| current.as_ref() != Some(saved));
                        let hydrated = editor.saved.is_some();
                        editor.entity = Load::Ready(config);
                        if !(hydrated && dirty) {
                            Self::fill(editor, &next, window, cx);
                            editor.saved = Some(next);
                        }
                    }
                    _ if editor.entity.ready().is_some() => {}
                    _ => editor.entity = Load::Failed,
                }
                cx.notify();
            });
        }));
    }

    /// Puts `form` into the controls.
    fn fill(editor: &mut Editor, form: &Form, window: &mut Window, cx: &mut App) {
        editor.mode = form.mode;
        editor.model = form.model.clone();
        editor.variant = form.variant.clone();
        editor.color = form.color.clone();
        editor.custom_color = false;
        let (description, system) = (form.description.clone(), form.system.clone());
        editor
            .description
            .update(cx, |input, cx| input.set_value(description, window, cx));
        editor
            .system
            .update(cx, |input, cx| input.set_value(system, window, cx));
        let variant = form.variant.clone();
        editor
            .variant_input
            .update(cx, |input, cx| input.set_value(variant, window, cx));
        let hex = form.color.clone();
        editor
            .hex
            .update(cx, |input, cx| input.set_value(hex, window, cx));
        for (field, value) in
            editor
                .numbers
                .iter_mut()
                .zip([form.temperature, form.top_p, form.steps])
        {
            field.value = value;
            let text = number_text(value);
            field
                .input
                .update(cx, |input, cx| input.set_value(text, window, cx));
        }
        editor.picker_applied.clear();
    }

    /// Reads the open agent's rules and the configured MCP servers.
    pub(crate) fn read_permissions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.target.clone() else {
            return;
        };
        let directory = self.directory.clone();
        let Some(editor) = &mut self.editor else {
            return;
        };
        if editor.draft.is_some() {
            return;
        }
        let (generation, name) = (editor.generation, editor.name.clone());
        if editor.permissions.is_none() {
            let custom = cx.new(|cx| {
                let mut state = InputState::new(window, cx);
                state.set_placeholder(
                    locale::strings(cx)
                        .get("settings.agents.page.permissionsEditor.customKeyPlaceholder"),
                    window,
                    cx,
                );
                state
            });
            let subscription = cx.subscribe_in(&custom, window, |this, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.add_custom_key(window, cx);
                }
                cx.notify();
            });
            editor.permissions = Some(Permissions {
                load: Load::Loading,
                global: Vec::new(),
                baseline: PermissionModel::default(),
                model: PermissionModel::default(),
                expanded: HashSet::new(),
                patterns: HashMap::new(),
                custom,
                mcp: Vec::new(),
                read: None,
                _subscriptions: vec![subscription],
            });
        }
        let permissions = editor.permissions.as_mut().expect("just set");
        permissions.load = Load::Loading;
        let client = target.client.clone();
        let reading = NetworkTask::spawn_on(&target.network, async move {
            tokio::join!(
                client.agent_permissions(&name, directory.as_deref()),
                async { client.mcp_config_names(directory.as_deref()).await.ok() }
            )
        });
        permissions.read = Some(cx.spawn_in(window, async move |this, cx| {
            let result = reading.await;
            let _ = this.update_in(cx, |this, _, cx| {
                let Some(permissions) = this
                    .editor
                    .as_mut()
                    .filter(|editor| editor.generation == generation)
                    .and_then(|editor| editor.permissions.as_mut())
                else {
                    return;
                };
                permissions.read = None;
                match result {
                    Some((Ok(rules), mcp)) => {
                        let model = PermissionModel::parse(&rules.agent);
                        permissions.global = rules.global;
                        permissions.baseline = model.clone();
                        permissions.model = model;
                        permissions.expanded.clear();
                        permissions.patterns.clear();
                        if let Some(mcp) = mcp {
                            permissions.mcp = mcp;
                        }
                        permissions.load = Load::Ready(());
                    }
                    _ => permissions.load = Load::Failed,
                }
                cx.notify();
            });
        }));
    }

    pub(crate) fn set_mode(
        &mut self,
        mode: AgentMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(editor) = &mut self.editor {
            editor.mode = mode;
            self.request_save(window, cx);
            cx.notify();
        }
    }

    pub(crate) fn set_color(&mut self, color: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(editor) = &mut self.editor {
            editor.custom_color = false;
            let text = color.clone();
            editor
                .hex
                .update(cx, |input, cx| input.set_value(text, window, cx));
            editor.color = color;
            self.request_save(window, cx);
            cx.notify();
        }
    }

    /// The custom swatch: the hex field opens for a colour of the user's own.
    pub(crate) fn open_custom_color(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(editor) = &mut self.editor {
            editor.custom_color = true;
            let hex = editor.hex.clone();
            hex.update(cx, |input, cx| input.focus(window, cx));
            cx.notify();
        }
    }

    /// A model choice clears the variant (`ModelSelector`'s `onChange`).
    pub(crate) fn set_model(&mut self, model: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(editor) = &mut self.editor {
            editor.model = model;
            editor.variant.clear();
            editor
                .variant_input
                .update(cx, |input, cx| input.set_value("", window, cx));
            self.request_save(window, cx);
            cx.notify();
        }
    }

    pub(crate) fn set_variant(
        &mut self,
        variant: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(editor) = &mut self.editor {
            let text = variant.clone();
            editor
                .variant_input
                .update(cx, |input, cx| input.set_value(text, window, cx));
            editor.variant = variant;
            self.request_save(window, cx);
            cx.notify();
        }
    }

    /// Typing keeps the form's value current; clearing the text saves at once
    /// (`onClear`), and leaving the field settles its text.
    fn number_event(
        &mut self,
        index: usize,
        event: &InputEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = &mut self.editor else {
            return;
        };
        let field = &mut editor.numbers[index];
        let text = field.input.read(cx).value().to_string();
        match event {
            InputEvent::Change => match field.spec.parse(&text) {
                None => {
                    field.value = None;
                    self.request_save(window, cx);
                }
                Some(Some(value)) => field.value = Some(value),
                Some(None) => {}
            },
            InputEvent::Blur => {
                if let Some(Some(value)) = field.spec.parse(&text) {
                    field.value = Some(value);
                }
                let settled = number_text(field.value);
                if settled != text {
                    field
                        .input
                        .update(cx, |input, cx| input.set_value(settled, window, cx));
                }
                self.request_save(window, cx);
            }
            _ => {}
        }
        cx.notify();
    }

    /// The stepper buttons: from the value, or the fallback when empty.
    pub(crate) fn step_number(
        &mut self,
        index: usize,
        action: StepAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = &mut self.editor else {
            return;
        };
        let field = &mut editor.numbers[index];
        let base = field.value.unwrap_or(field.spec.fallback);
        let delta = match action {
            StepAction::Increment => field.spec.step,
            StepAction::Decrement => -field.spec.step,
        };
        let value = field.spec.normalize(base + delta);
        field.value = Some(value);
        let text = number_text(Some(value));
        field
            .input
            .update(cx, |input, cx| input.set_value(text, window, cx));
        self.request_save(window, cx);
        cx.notify();
    }

    pub(crate) fn clear_number(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = &mut self.editor else {
            return;
        };
        let field = &mut editor.numbers[index];
        field.value = None;
        field
            .input
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.request_save(window, cx);
        cx.notify();
    }

    // --- Permissions ---

    fn permissions_mut(&mut self) -> Option<&mut Permissions> {
        self.editor
            .as_mut()?
            .permissions
            .as_mut()
            .filter(|permissions| permissions.load.ready().is_some())
    }

    pub(crate) fn set_global(
        &mut self,
        effect: Option<PermissionEffect>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(permissions) = self.permissions_mut() {
            permissions.model.global = effect;
            self.request_save(window, cx);
            cx.notify();
        }
    }

    pub(crate) fn set_key_effect(
        &mut self,
        key: &str,
        effect: Option<PermissionEffect>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(permissions) = self.permissions_mut() {
            permissions.model.set_key_effect(key, effect);
            self.request_save(window, cx);
            cx.notify();
        }
    }

    pub(crate) fn toggle_expanded(
        &mut self,
        key: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(permissions) = self.permissions_mut() else {
            return;
        };
        if !permissions.expanded.remove(key) {
            permissions.expanded.insert(key.to_owned());
            self.ensure_pattern_inputs(key, window, cx);
        }
        cx.notify();
    }

    /// One text field per pattern of `key`, in order.
    fn ensure_pattern_inputs(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(permissions) = self.permissions_mut() else {
            return;
        };
        let patterns: Vec<String> = permissions
            .model
            .key(key)
            .map(|state| {
                state
                    .patterns
                    .iter()
                    .map(|entry| entry.pattern.clone())
                    .collect()
            })
            .unwrap_or_default();
        let inputs = permissions.patterns.entry(key.to_owned()).or_default();
        while inputs.len() < patterns.len() {
            let text = patterns[inputs.len()].clone();
            let input = cx.new(|cx| {
                let mut state = InputState::new(window, cx);
                state.set_placeholder(
                    locale::strings(cx)
                        .get("settings.agents.page.permissionsEditor.patternPlaceholder"),
                    window,
                    cx,
                );
                state.set_value(text, window, cx);
                state
            });
            let tool = key.to_owned();
            let subscription =
                cx.subscribe_in(&input, window, move |this, input, event, window, cx| {
                    this.pattern_event(&tool, input, event, window, cx)
                });
            // Lives as long as the input; a removed row's input no longer
            // finds its index and does nothing.
            subscription.detach();
            inputs.push(input);
        }
        inputs.truncate(patterns.len());
    }

    fn pattern_event(
        &mut self,
        key: &str,
        input: &Entity<InputState>,
        event: &InputEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let text = input.read(cx).value().to_string();
        let Some(permissions) = self.permissions_mut() else {
            return;
        };
        let Some(index) = permissions
            .patterns
            .get(key)
            .and_then(|inputs| inputs.iter().position(|entry| entry == input))
        else {
            return;
        };
        match event {
            InputEvent::Change => {
                let effect = permissions
                    .model
                    .key(key)
                    .and_then(|state| state.patterns.get(index))
                    .map_or(PermissionEffect::Allow, |entry| entry.effect);
                permissions.model.set_pattern(key, index, &text, effect);
            }
            InputEvent::Blur => self.request_save(window, cx),
            _ => {}
        }
        cx.notify();
    }

    pub(crate) fn set_pattern_effect(
        &mut self,
        key: &str,
        index: usize,
        effect: PermissionEffect,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(permissions) = self.permissions_mut() else {
            return;
        };
        let Some(pattern) = permissions
            .model
            .key(key)
            .and_then(|state| state.patterns.get(index))
            .map(|entry| entry.pattern.clone())
        else {
            return;
        };
        permissions.model.set_pattern(key, index, &pattern, effect);
        self.request_save(window, cx);
        cx.notify();
    }

    pub(crate) fn add_pattern(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(permissions) = self.permissions_mut() else {
            return;
        };
        permissions.model.add_pattern(key);
        permissions.expanded.insert(key.to_owned());
        self.ensure_pattern_inputs(key, window, cx);
        cx.notify();
    }

    pub(crate) fn remove_pattern(
        &mut self,
        key: &str,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(permissions) = self.permissions_mut() else {
            return;
        };
        permissions.model.remove_pattern(key, index);
        if let Some(inputs) = permissions.patterns.get_mut(key)
            && index < inputs.len()
        {
            inputs.remove(index);
        }
        self.request_save(window, cx);
        cx.notify();
    }

    pub(crate) fn add_custom_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(permissions) = self.permissions_mut() else {
            return;
        };
        let key = permissions.custom.read(cx).value().trim().to_owned();
        if key.is_empty() || key == "*" {
            return;
        }
        permissions.model.add_custom_key(&key);
        let custom = permissions.custom.clone();
        custom.update(cx, |input, cx| input.set_value("", window, cx));
        self.request_save(window, cx);
        cx.notify();
    }

    // --- Writes ---

    /// The page's autosave (`save`). A form or rule set that differs from
    /// the last one submitted is accepted as a write of its own at once; the
    /// server gets them in order. A failed write keeps the edit, and the next
    /// request or Retry sends it again.
    pub(crate) fn request_save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.writes.closing() {
            return;
        }
        let (Some(form), Some(target)) = (self.form(cx), self.target.clone()) else {
            return;
        };
        let Some(editor) = &mut self.editor else {
            return;
        };
        if editor.draft.is_some() || self.deleting.contains(&editor.name) {
            return;
        }
        let (Some(saved), Some(entity)) = (editor.saved.clone(), editor.entity.ready().cloned())
        else {
            return;
        };
        let in_flight = editor.submitted.is_some();
        let (form_baseline, rules_baseline) = match &editor.submitted {
            Some((form, rules)) => (
                form.clone(),
                rules.clone().or_else(|| {
                    editor
                        .permissions
                        .as_ref()
                        .map(|permissions| permissions.baseline.clone())
                }),
            ),
            None => (
                saved.clone(),
                editor
                    .permissions
                    .as_ref()
                    .map(|permissions| permissions.baseline.clone()),
            ),
        };
        let rules = editor
            .permissions
            .as_ref()
            .filter(|permissions| permissions.load.ready().is_some())
            .map(|permissions| permissions.model.clone());
        let rules_changed = match (&rules, &rules_baseline) {
            (Some(rules), Some(baseline)) => !rules.writes_same(baseline),
            _ => false,
        };
        let form_changed = form != form_baseline;
        if !form_changed && !rules_changed {
            if !in_flight {
                self.save_failed = false;
            }
            return;
        }
        // Rules not yet confirmed go out again, so a failed rules write ahead
        // of this one stops its fields, as the reference's single save does.
        let rules_changed = match (&rules, &editor.permissions) {
            (Some(rules), Some(permissions)) => !rules.writes_same(&permissions.baseline),
            _ => false,
        };
        editor.revision += 1;
        let (generation, revision) = (editor.generation, editor.revision);
        editor.submitted = Some((form.clone(), rules.clone()));
        let rule_list = rules_changed.then(|| rules.as_ref().expect("changed").serialize());
        let changes = form_changed.then(|| form.changes(&entity, &saved.color, None));
        let name = editor.name.clone();
        let directory = self.directory.clone();
        let client = target.client.clone();
        let write_directory = directory.clone();
        let (id, writing) = self.writes.submit(&target, async move {
            let directory = write_directory.as_deref();
            if let Some(rules) = rule_list {
                let changes = AgentChanges {
                    permissions: Some(rules),
                    ..AgentChanges::default()
                };
                if client
                    .update_agent(&name, &changes, directory)
                    .await
                    .is_err()
                {
                    return SaveOutcome::PermissionsFailed;
                }
            }
            if let Some(changes) = changes
                && client
                    .update_agent(&name, &changes, directory)
                    .await
                    .is_err()
            {
                return SaveOutcome::FieldsFailed;
            }
            SaveOutcome::Saved
        });
        let written_changes = form.changes(&entity, &saved.color, None);
        let completion = cx.spawn_in(window, async move |this, cx| {
            let result = writing.await.ok();
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, &directory, cx) {
                    return;
                }
                let outcome = result.unwrap_or(SaveOutcome::FieldsFailed);
                let rules_saved = !matches!(outcome, SaveOutcome::PermissionsFailed);
                let saved_all = matches!(outcome, SaveOutcome::Saved);
                if rules_saved && (rules_changed || saved_all) {
                    this.read_list(cx);
                    this.refresh_catalog(cx);
                }
                let mut reread = false;
                // An editor left meanwhile took its edit with it, as in the
                // reference; its failed write is still reported below.
                if let Some(editor) = this
                    .editor
                    .as_mut()
                    .filter(|editor| editor.generation == generation)
                {
                    if rules_saved
                        && rules_changed
                        && let (Some(permissions), Some(rules)) =
                            (editor.permissions.as_mut(), rules)
                    {
                        permissions.baseline = rules;
                    }
                    if saved_all && form_changed {
                        if let Load::Ready(entity) = &mut editor.entity {
                            entity.model = written_changes.model.clone().flatten();
                            entity.system = written_changes.system.clone().flatten();
                            entity.steps = written_changes.steps.flatten();
                            entity.request = written_changes.request.clone().flatten();
                        }
                        editor.saved = Some(form);
                        reread = true;
                    }
                    if editor.revision == revision {
                        editor.submitted = None;
                        this.save_failed = !saved_all;
                    }
                }
                if reread {
                    this.read_entity(window, cx);
                }
                if !saved_all {
                    let strings = locale::strings(cx).clone();
                    let reason = strings.get(match outcome {
                        SaveOutcome::PermissionsFailed => {
                            "settings.agents.page.permissionsEditor.toast.saveFailed"
                        }
                        _ => "settings.agents.page.toast.updateFailed",
                    });
                    let text = strings.format(
                        "settings.common.status.saveFailedReason",
                        &[("reason", &reason)],
                    );
                    this.toast(text, false, window, cx);
                }
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    /// Creates the draft (`handleCreate`).
    pub(crate) fn create(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.writes.closing() {
            return;
        }
        let (Some(form), Some(target)) = (self.form(cx), self.target.clone()) else {
            return;
        };
        let Some(editor) = &self.editor else {
            return;
        };
        let Some(draft) = editor.draft.clone() else {
            return;
        };
        if editor.creating {
            return;
        }
        let name = agent_name(&editor.name_input.read(cx).value());
        let strings = locale::strings(cx).clone();
        let refusal = if name.is_empty() {
            Some("settings.agents.sidebar.toast.agentNameRequired")
        } else if self.agent(&name).is_some() {
            Some("settings.agents.sidebar.toast.agentExists")
        } else {
            None
        };
        if let Some(key) = refusal {
            self.toast(strings.get(key), false, window, cx);
            return;
        }
        let editor = self.editor.as_mut().expect("checked above");
        editor.creating = true;
        let generation = editor.generation;
        let scope = editor.scope;
        let changes = form.changes(&AgentEntity::default(), "", Some(&draft));
        let directory = self.directory.clone();
        let client = target.client.clone();
        let (write_directory, write_name) = (directory.clone(), name.clone());
        let (id, writing) = self.writes.submit(&target, async move {
            client
                .create_agent(&write_name, &changes, scope, write_directory.as_deref())
                .await
        });
        let completion = cx.spawn_in(window, async move |this, cx| {
            let result: Option<Result<(), AgentError>> = writing.await.ok();
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, &directory, cx) {
                    return;
                }
                let created = matches!(result, Some(Ok(())));
                let strings = locale::strings(cx).clone();
                if created {
                    this.read_list(cx);
                    this.refresh_catalog(cx);
                }
                let open = this
                    .editor
                    .as_ref()
                    .is_some_and(|editor| editor.generation == generation);
                if open {
                    if let Some(editor) = this.editor.as_mut() {
                        editor.creating = false;
                    }
                    if created {
                        // The draft becomes the agent it created.
                        this.open_editor(name.clone(), None, window, cx);
                    }
                }
                this.toast(
                    strings.get(if created {
                        "settings.agents.page.toast.created"
                    } else {
                        "settings.agents.page.toast.createFailed"
                    }),
                    created,
                    window,
                    cx,
                );
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    pub(crate) fn cancel_create(&mut self, cx: &mut Context<Self>) {
        self.editor = None;
        self.selected = None;
        self.save_failed = false;
        cx.notify();
    }

    /// `handleDuplicateAgent`: a draft from the agent's own stored entry.
    pub(crate) fn duplicate(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.target.clone() else {
            return;
        };
        let Some(agent) = self.agent(&name).cloned() else {
            return;
        };
        let new_name = copy_name(&name, |candidate| self.agent(candidate).is_some());
        let directory = self.directory.clone();
        let client = target.client.clone();
        let reading = NetworkTask::spawn_on(&target.network, async move {
            client.agent_entity(&name, directory.as_deref()).await
        });
        let read_directory = self.directory.clone();
        self.duplicate_read = Some(cx.spawn_in(window, async move |this, cx| {
            let result = reading.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.duplicate_read = None;
                if !this.current(&target, &read_directory, cx) {
                    return;
                }
                let Some(Ok(envelope)) = result else {
                    let text =
                        locale::strings(cx).get("settings.agents.sidebar.toast.renameFailed");
                    this.toast(text, false, window, cx);
                    return;
                };
                this.request_save(window, cx);
                let config = envelope.config;
                let (model, variant) = split_model(config.model.as_deref());
                let draft = Draft {
                    scope: envelope.scope.or(agent.scope).unwrap_or_default(),
                    hidden: config.hidden,
                    permissions: config.permissions.clone(),
                    form: Form {
                        description: config.description.clone().unwrap_or_default(),
                        mode: config
                            .mode
                            .or(agent.entry.mode)
                            .unwrap_or(AgentMode::Subagent),
                        model,
                        variant,
                        steps: config.steps.map(|steps| steps as f64),
                        temperature: config.body_number("temperature"),
                        top_p: config.body_number("top_p"),
                        system: config.system.clone().unwrap_or_default(),
                        color: String::new(),
                    },
                };
                this.open_editor(new_name.clone(), Some(draft), window, cx);
            });
        }));
    }

    /// `setAgentDisabled`: the agent's file keeps it; OpenCode stops loading it.
    pub(crate) fn set_disabled(
        &mut self,
        name: String,
        disabled: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.writes.closing() || self.toggling.is_some() || self.deleting.contains(&name) {
            return;
        }
        let Some(target) = self.target.clone() else {
            return;
        };
        self.toggling = Some(name.clone());
        let directory = self.directory.clone();
        let client = target.client.clone();
        let (write_directory, write_name) = (directory.clone(), name.clone());
        let (id, writing) = self.writes.submit(&target, async move {
            let changes = AgentChanges {
                disabled: Some(disabled),
                ..AgentChanges::default()
            };
            client
                .update_agent(&write_name, &changes, write_directory.as_deref())
                .await
        });
        let completion = cx.spawn_in(window, async move |this, cx| {
            let result: Option<Result<(), AgentError>> = writing.await.ok();
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, &directory, cx) {
                    return;
                }
                this.toggling = None;
                let strings = locale::strings(cx).clone();
                if matches!(result, Some(Ok(()))) {
                    if disabled && this.selected.as_deref() == Some(name.as_str()) {
                        this.selected = None;
                        this.editor = None;
                        this.save_failed = false;
                    }
                    let key = if disabled {
                        "settings.agents.sidebar.toast.agentDisabled"
                    } else {
                        "settings.agents.sidebar.toast.agentEnabled"
                    };
                    this.toast(strings.format(key, &[("name", &name)]), true, window, cx);
                    this.read_list(cx);
                    this.refresh_catalog(cx);
                } else {
                    let key = if disabled {
                        "settings.agents.sidebar.toast.disableFailed"
                    } else {
                        "settings.agents.sidebar.toast.enableFailed"
                    };
                    this.toast(strings.get(key), false, window, cx);
                }
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    /// Asks before deleting a custom agent.
    pub(crate) fn ask_delete(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let strings = locale::strings(cx).clone();
        if self.agent(&name).is_some_and(SettingsAgent::is_built_in) {
            self.toast(
                strings.get("settings.agents.sidebar.toast.builtInCannotDelete"),
                false,
                window,
                cx,
            );
            return;
        }
        confirm(
            cx.weak_entity(),
            strings.get("settings.agents.sidebar.dialog.deleteTitle"),
            strings.format(
                "settings.agents.sidebar.dialog.deleteDescription",
                &[("name", &name)],
            ),
            strings.get("settings.common.actions.delete"),
            window,
            cx,
            move |this, window, cx| this.delete(name.clone(), window, cx),
        );
    }

    /// Deletes an agent. From here until the answer the agent takes no save
    /// and no second delete.
    pub(crate) fn delete(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.writes.closing() || self.deleting.contains(&name) {
            return;
        }
        let Some(target) = self.target.clone() else {
            return;
        };
        let scope = self.agent(&name).and_then(|agent| agent.scope);
        self.deleting.insert(name.clone());
        let directory = self.directory.clone();
        let client = target.client.clone();
        let (write_directory, removed) = (directory.clone(), name.clone());
        let (id, writing) = self.writes.submit(&target, async move {
            client
                .delete_agent(&removed, scope, write_directory.as_deref())
                .await
        });
        let completion = cx.spawn_in(window, async move |this, cx| {
            let result: Option<Result<(), AgentError>> = writing.await.ok();
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, &directory, cx) {
                    return;
                }
                this.deleting.remove(&name);
                let strings = locale::strings(cx).clone();
                match result {
                    Some(Ok(())) => {
                        if this.selected.as_deref() == Some(name.as_str()) {
                            this.selected = None;
                            this.editor = None;
                            this.save_failed = false;
                        }
                        this.toast(
                            strings.format(
                                "settings.agents.sidebar.toast.agentDeleted",
                                &[("name", &name)],
                            ),
                            true,
                            window,
                            cx,
                        );
                        this.read_list(cx);
                        this.refresh_catalog(cx);
                    }
                    Some(Err(error)) if definition_missing(&error) => {
                        let text = strings.get("settings.agents.sidebar.toast.definitionNotFound");
                        this.toast(text, false, window, cx);
                    }
                    _ => {
                        let text = strings.get("settings.agents.sidebar.toast.deleteFailed");
                        this.toast(text, false, window, cx);
                    }
                }
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
    }

    /// Opens the rename dialog with the agent's name.
    pub(crate) fn open_rename(
        &mut self,
        name: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let scope = self.agent(&name).and_then(|agent| agent.scope);
        let value = name.clone();
        let input = cx.new(|cx| {
            let mut state = InputState::new(window, cx);
            state.set_placeholder(
                locale::strings(cx).get("settings.agents.sidebar.renameDialog.placeholder"),
                window,
                cx,
            );
            state.set_value(value, window, cx);
            state
        });
        input.update(cx, |input, cx| input.focus(window, cx));
        let subscription = cx.subscribe_in(&input, window, |this, _, event, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.rename(window, cx);
            }
        });
        self.rename = Some(Rename {
            agent: name,
            scope,
            input,
            _subscription: subscription,
        });
        crate::agents_settings_view::open_rename_dialog(cx.weak_entity(), window, cx);
    }

    /// `handleRenameAgent`: a copy under the new name, then a delete of the
    /// old one, both from the agent's own stored entry.
    pub(crate) fn rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.writes.closing() {
            return;
        }
        let Some(rename) = &self.rename else {
            return;
        };
        let Some(target) = self.target.clone() else {
            return;
        };
        let old = rename.agent.clone();
        let scope = rename.scope;
        let name = agent_name(&rename.input.read(cx).value());
        let strings = locale::strings(cx).clone();
        if name.is_empty() {
            self.toast(
                strings.get("settings.agents.sidebar.toast.agentNameRequired"),
                false,
                window,
                cx,
            );
            return;
        }
        if name == old {
            self.rename = None;
            window.close_dialog(cx);
            return;
        }
        if self.agent(&name).is_some() {
            self.toast(
                strings.get("settings.agents.sidebar.toast.agentExists"),
                false,
                window,
                cx,
            );
            return;
        }
        if self.deleting.contains(&old) {
            return;
        }
        // The old agent takes no save while it is being replaced.
        self.deleting.insert(old.clone());
        let directory = self.directory.clone();
        let client = target.client.clone();
        let (write_directory, write_old, write_name) =
            (directory.clone(), old.clone(), name.clone());
        let (id, writing) = self.writes.submit(&target, async move {
            let directory = write_directory.as_deref();
            let Ok(envelope) = client.agent_entity(&write_old, directory).await else {
                return RenameOutcome::ReadFailed;
            };
            let scope_to_write = envelope.scope.or(scope).unwrap_or_default();
            let changes = AgentChanges::of(&envelope.config);
            if client
                .create_agent(&write_name, &changes, scope_to_write, directory)
                .await
                .is_err()
            {
                return RenameOutcome::CreateFailed;
            }
            match client.delete_agent(&write_old, scope, directory).await {
                Ok(()) => RenameOutcome::Renamed,
                Err(_) => RenameOutcome::DeleteFailed,
            }
        });
        let completion = cx.spawn_in(window, async move |this, cx| {
            let outcome = writing.await.unwrap_or(RenameOutcome::CreateFailed);
            let _ = this.update_in(cx, |this, window, cx| {
                this.writes.finish(id);
                if !this.current(&target, &directory, cx) {
                    return;
                }
                this.deleting.remove(&old);
                let strings = locale::strings(cx).clone();
                let (text, success) = match outcome {
                    RenameOutcome::ReadFailed => {
                        // The dialog stays open, as the reference's early return.
                        let text = strings.get("settings.agents.sidebar.toast.renameFailed");
                        this.toast(text, false, window, cx);
                        return;
                    }
                    RenameOutcome::CreateFailed => (
                        strings.get("settings.agents.sidebar.toast.renameFailed"),
                        false,
                    ),
                    RenameOutcome::DeleteFailed => (
                        strings.get("settings.agents.sidebar.toast.removeOldAfterRenameFailed"),
                        false,
                    ),
                    RenameOutcome::Renamed => (
                        strings.format(
                            "settings.agents.sidebar.toast.agentRenamed",
                            &[("name", &name)],
                        ),
                        true,
                    ),
                };
                if !matches!(outcome, RenameOutcome::CreateFailed) {
                    this.read_list(cx);
                    this.refresh_catalog(cx);
                }
                if success {
                    this.open_editor(name.clone(), None, window, cx);
                } else if matches!(outcome, RenameOutcome::DeleteFailed)
                    && this.selected.as_deref() == Some(old.as_str())
                {
                    this.selected = None;
                    this.editor = None;
                }
                this.toast(text, success, window, cx);
                if this
                    .rename
                    .as_ref()
                    .is_some_and(|rename| rename.agent == old)
                {
                    this.rename = None;
                    window.close_dialog(cx);
                }
                cx.notify();
            });
        });
        self.writes.observe(id, completion);
        cx.notify();
    }

    // --- Close and quit ---

    /// Commits text still held by a focused field before writers freeze.
    pub(crate) fn prepare_close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.request_save(window, cx);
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
        self.writes.take_quit_write(self.network.take(), cx)
    }

    /// Every `agents.*` result starts a draft (`prepareSettingsSearchTarget`)
    /// and focuses its field; `agents.create` focuses the name.
    pub(crate) fn reveal(&mut self, item: &str, window: &mut Window, cx: &mut Context<Self>) {
        if !item.starts_with("agents.") {
            return;
        }
        self.create_new(window, cx);
        let Some(editor) = &self.editor else {
            return;
        };
        let focus: Option<FocusField> = match item {
            "agents.create" | "agents.name" => {
                let input = editor.name_input.clone();
                Some(Box::new(move |window, cx| {
                    input.update(cx, |input, cx| input.focus(window, cx))
                }))
            }
            "agents.system-prompt" => {
                let input = editor.system.clone();
                Some(Box::new(move |window, cx| {
                    input.update(cx, |input, cx| input.focus(window, cx))
                }))
            }
            "agents.variant" => {
                let input = editor.variant_input.clone();
                Some(Box::new(move |window, cx| {
                    input.update(cx, |input, cx| input.focus(window, cx))
                }))
            }
            "agents.temperature" | "agents.top-p" | "agents.steps" => {
                let index = match item {
                    "agents.temperature" => 0,
                    "agents.top-p" => 1,
                    _ => 2,
                };
                let input = editor.numbers[index].input.clone();
                Some(Box::new(move |window, cx| {
                    input.update(cx, |input, cx| input.focus(window, cx))
                }))
            }
            "agents.model" => {
                let picker = editor.model_picker.clone();
                Some(Box::new(move |window, cx| {
                    picker.update(cx, |picker, cx| picker.focus(window, cx))
                }))
            }
            _ => None,
        };
        if let Some(focus) = focus {
            focus(window, cx);
        }
    }

    /// The models the picker offers: "not selected", the directory's catalog,
    /// and the stored value when the catalog lacks it. Also the variants the
    /// current model offers.
    pub(crate) fn model_choices(&self, form: &Form, cx: &App) -> (Vec<Choice>, Vec<String>) {
        let mut models = vec![Choice {
            value: String::new(),
            label: locale::strings(cx).get("settings.agents.modelSelector.notSelected"),
        }];
        let mut variants = Vec::new();
        let providers = self.owner.upgrade().and_then(|owner| {
            let workspace = owner.read(cx);
            let catalog = workspace
                .send_catalog
                .directory(self.directory.as_deref()?)?;
            catalog.providers.ready().cloned()
        });
        let current = parse_model_selection(&form.model, None);
        for provider in providers.iter().flatten() {
            let provider_name = provider.name.as_deref().unwrap_or(&provider.id);
            for model in &provider.models {
                models.push(Choice {
                    value: format!("{}/{}", provider.id, model.id),
                    label: format!(
                        "{provider_name} / {}",
                        model.name.as_deref().unwrap_or(&model.id)
                    )
                    .into(),
                });
                if current.as_ref().is_some_and(|current| {
                    current.provider_id == provider.id
                        && (current.model_id == model.id
                            || model.provider_model_id.as_deref() == Some(&current.model_id))
                }) && variants.is_empty()
                {
                    variants = model.variants.clone();
                }
            }
        }
        if !models.iter().any(|choice| choice.value == form.model) {
            models.push(Choice {
                value: form.model.clone(),
                label: form.model.clone().into(),
            });
        }
        (models, variants)
    }
}

enum RenameOutcome {
    ReadFailed,
    CreateFailed,
    DeleteFailed,
    Renamed,
}

/// The refusals the reference reads as "no definition to delete".
fn definition_missing(error: &AgentError) -> bool {
    error.message().is_some_and(|message| {
        let message = message.to_lowercase();
        ["built-in", "not deletable", "not found"]
            .iter()
            .any(|needle| message.contains(needle))
    })
}

#[cfg(test)]
#[path = "agents_settings_tests.rs"]
mod tests;
