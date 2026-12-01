//! Retained Markdown state and logical selection for one session's transcript.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Instant;

use gpui_kit::base::text::{
    MarkdownExtensions, TextView, TextViewSelectionDocument, TextViewSelectionKey, TextViewState,
};
use gpui_kit::{App, AppContext, Entity, WeakEntity};
use openchamber_native_core::ids::{MessageId, PartId};
use openchamber_native_core::reply_display::ReplySample;
use openchamber_native_core::tool_shells::is_invisible;
use openchamber_native_core::transcript::{
    Message, PartContent, Role, Transcript, TranscriptChange,
};

use crate::markdown_view::{self, Author, Nesting};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum MemberId {
    User(MessageId),
    Part(MessageId, PartId),
    Reasoning(MessageId, PartId),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ChildId {
    start: usize,
    ordinal: usize,
    code: bool,
}

/// The view and custom-block views stay alive while their message exists.
pub(crate) struct RetainedText {
    pub(crate) text: Entity<TextViewState>,
    document: TextViewSelectionDocument,
    key: TextViewSelectionKey,
    keys: Rc<Cell<u64>>,
    children: HashMap<ChildId, Entity<RetainedText>>,
    extensions: Arc<MarkdownExtensions>,
}

fn next_key(keys: &Cell<u64>) -> TextViewSelectionKey {
    let key = keys.get();
    keys.set(
        key.checked_add(1)
            .expect("selection member IDs are not exhausted"),
    );
    TextViewSelectionKey(key)
}

impl RetainedText {
    fn new(
        document: TextViewSelectionDocument,
        keys: Rc<Cell<u64>>,
        source: &str,
        nesting: Option<Nesting>,
        cx: &mut App,
    ) -> Entity<Self> {
        let key = next_key(&keys);
        cx.new(|cx| {
            let owner = cx.entity().downgrade();
            let extensions = nesting.map_or_else(
                || Arc::new(MarkdownExtensions::default()),
                |nesting| markdown_view::extensions(nesting, Some(owner)),
            );
            let text = cx.new(|cx| {
                let mut text = TextViewState::markdown(source, cx);
                text.set_markdown_extensions(extensions.clone(), cx);
                text
            });
            Self {
                text,
                document,
                key,
                keys,
                children: HashMap::new(),
                extensions,
            }
        })
    }

    fn element(&self) -> TextView {
        TextView::new(&self.text)
            .markdown_extensions(self.extensions.as_ref().clone())
            .on_link_click(crate::markdown_links::on_markdown_link_click)
    }

    fn update_text(&mut self, source: &str, cx: &mut App) {
        if let Err(error) = self.document.set_text(self.key, source, cx) {
            tracing::warn!(%error, "retained Markdown could not be updated");
        }
        let removed: Vec<ChildId> = self
            .children
            .iter()
            .filter(|(_, child)| self.document.member(child.read(cx).key).is_none())
            .map(|(id, _)| id.clone())
            .collect();
        for id in removed {
            if let Some(child) = self.children.remove(&id) {
                self.document.remove(child.read(cx).key, cx);
            }
        }
    }
}

/// A custom block asks its retained parent for its own retained text view.
pub(crate) fn child(
    owner: &WeakEntity<RetainedText>,
    source: Range<usize>,
    ordinal: usize,
    text: &str,
    nesting: Option<Nesting>,
    cx: &mut App,
) -> Option<TextView> {
    owner
        .update(cx, |parent, cx| {
            let id = ChildId {
                start: source.start,
                ordinal,
                code: nesting.is_none(),
            };
            if let Some(child) = parent.children.get(&id) {
                let key = child.read(cx).key;
                if let Err(error) = parent.document.set_child_source(key, source.clone(), cx) {
                    tracing::warn!(%error, "custom Markdown source range could not be updated");
                    return None;
                }
                child.update(cx, |child, cx| child.update_text(text, cx));
                return Some(child.read(cx).element());
            }
            let child = RetainedText::new(
                parent.document.clone(),
                parent.keys.clone(),
                text,
                nesting,
                cx,
            );
            let state = child.read(cx).text.clone();
            let key = child.read(cx).key;
            if let Err(error) = parent
                .document
                .attach_child(key, parent.key, source, &state, cx)
            {
                tracing::warn!(%error, "custom Markdown selection could not be attached");
                return None;
            }
            let element = child.read(cx).element();
            parent.children.insert(id, child);
            Some(element)
        })
        .ok()
        .flatten()
}

struct Member {
    state: Entity<RetainedText>,
    order: u64,
    reply: Option<ReplySample>,
}

#[derive(Clone, Copy)]
enum RowSync {
    Transcript,
    Presentation { keep_visible: bool },
}

/// Its lifetime and IDs are scoped to one OpenSession, including its runtime.
pub(crate) struct TranscriptSelection {
    pub(crate) document: TextViewSelectionDocument,
    keys: Rc<Cell<u64>>,
    members: HashMap<MemberId, Member>,
    reasoning: HashMap<MemberId, ReplySample>,
    rows: HashMap<MessageId, Vec<MemberId>>,
    /// None while idle. The boolean is the current profile's live reveal choice.
    reply_mode: Option<bool>,
    unfinished: HashSet<MessageId>,
    pending: HashMap<MessageId, Instant>,
}

impl TranscriptSelection {
    #[cfg(test)]
    pub(crate) fn new(transcript: &Transcript, cx: &mut App) -> Self {
        Self::with_reply_mode(transcript, None, cx)
    }

    pub(crate) fn with_reply_mode(
        transcript: &Transcript,
        reply_mode: Option<bool>,
        cx: &mut App,
    ) -> Self {
        let mut selection = Self {
            document: TextViewSelectionDocument::new(),
            keys: Rc::new(Cell::new(1)),
            members: HashMap::new(),
            reasoning: HashMap::new(),
            rows: HashMap::new(),
            reply_mode,
            unfinished: HashSet::new(),
            pending: HashMap::new(),
        };
        selection.sync(transcript, &TranscriptChange::Reset, cx);
        selection
    }

    pub(crate) fn view(
        &self,
        message: &MessageId,
        part: Option<&PartId>,
        cx: &App,
    ) -> Option<TextView> {
        let id = part.map_or_else(
            || MemberId::User(message.clone()),
            |part| MemberId::Part(message.clone(), part.clone()),
        );
        self.members
            .get(&id)
            .map(|member| member.state.read(cx).element())
    }

    pub(crate) fn assistant_view(
        &self,
        message: &MessageId,
        part: &PartId,
        source: &str,
        cx: &App,
    ) -> Option<TextView> {
        let member = self
            .members
            .get(&MemberId::Part(message.clone(), part.clone()))?;
        let shown = member.reply.as_ref().map_or(source, ReplySample::shown);
        (!is_invisible(shown)).then(|| member.state.read(cx).element())
    }

    pub(crate) fn shown_reasoning(&self, message: &MessageId, part: &PartId) -> &str {
        self.reasoning
            .get(&MemberId::Reasoning(message.clone(), part.clone()))
            .map_or("", ReplySample::shown)
    }

    /// Spoken message content uses the same Markdown projection as selection.
    pub(crate) fn accessible_text(&self, message: &MessageId, cx: &App) -> String {
        let mut text = String::new();
        if let Some(members) = self.rows.get(message) {
            for id in members {
                if let Some(member) = self.members.get(id)
                    && !member
                        .reply
                        .as_ref()
                        .is_some_and(|reply| is_invisible(reply.shown()))
                {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    let rendered = member.state.read(cx).text.read(cx).rendered_text();
                    text.push_str(rendered.as_str());
                }
            }
        }
        text
    }

    pub(crate) fn sync(
        &mut self,
        transcript: &Transcript,
        change: &TranscriptChange,
        cx: &mut App,
    ) {
        let now = cx.background_executor().now();
        match change {
            TranscriptChange::Unchanged | TranscriptChange::NeedsReconcile => return,
            TranscriptChange::Updated { row } => {
                if let Some(message) = transcript.message(*row) {
                    self.sync_row(message, *row, now, RowSync::Transcript, cx);
                }
                return;
            }
            _ => {}
        }
        let mut live = HashSet::new();
        for (row, message) in transcript.messages().iter().enumerate() {
            live.insert(message.info.id.clone());
            self.sync_row(message, row, now, RowSync::Transcript, cx);
        }
        let removed: Vec<MessageId> = self
            .rows
            .keys()
            .filter(|id| !live.contains(*id))
            .cloned()
            .collect();
        for message in removed {
            self.unfinished.remove(&message);
            self.pending.remove(&message);
            if let Some(members) = self.rows.remove(&message) {
                for member in members {
                    self.remove(&member, cx);
                }
            }
        }
    }

    pub(crate) fn next_reply_sample(&self) -> Option<Instant> {
        self.pending.values().copied().min()
    }

    pub(crate) fn sample_replies(&mut self, transcript: &Transcript, cx: &mut App) -> Vec<usize> {
        let now = cx.background_executor().now();
        let due: Vec<_> = self
            .pending
            .iter()
            .filter_map(|(id, deadline)| (*deadline <= now).then(|| id.clone()))
            .collect();
        self.refresh_reply_rows(transcript, due, now, false, cx)
    }

    pub(crate) fn set_reply_mode(
        &mut self,
        transcript: &Transcript,
        mode: Option<bool>,
        cx: &mut App,
    ) -> Vec<usize> {
        if self.reply_mode == mode {
            return Vec::new();
        }
        let keep_visible = self.reply_mode.is_none();
        self.reply_mode = mode;
        let unfinished = self.unfinished.iter().cloned().collect();
        self.refresh_reply_rows(
            transcript,
            unfinished,
            cx.background_executor().now(),
            keep_visible,
            cx,
        )
    }

    fn refresh_reply_rows(
        &mut self,
        transcript: &Transcript,
        messages: Vec<MessageId>,
        now: Instant,
        keep_visible: bool,
        cx: &mut App,
    ) -> Vec<usize> {
        messages
            .into_iter()
            .filter_map(|id| {
                self.pending.remove(&id);
                let row = transcript.row_of(&id)?;
                self.sync_row(
                    transcript.message(row)?,
                    row,
                    now,
                    RowSync::Presentation { keep_visible },
                    cx,
                )
                .then_some(row)
            })
            .collect()
    }

    /// Text-only deltas do not disturb list measurements while their source is held.
    pub(crate) fn sync_reply_delta(
        &mut self,
        message: &MessageId,
        part: &PartId,
        content: &PartContent,
        cx: &mut App,
    ) -> Option<bool> {
        let now = cx.background_executor().now();
        let (changed, deadline) = match content {
            PartContent::Text { text } => self.sync_answer_delta(message, part, text, now, cx)?,
            PartContent::Reasoning { text } => {
                let id = MemberId::Reasoning(message.clone(), part.clone());
                self.reasoning.get_mut(&id)?.offer_reasoning(text, now)
            }
            _ => return None,
        };
        if let Some(deadline) = deadline {
            let next = self.pending.entry(message.clone()).or_insert(deadline);
            *next = (*next).min(deadline);
        }
        Some(changed)
    }

    fn sync_answer_delta(
        &mut self,
        message: &MessageId,
        part: &PartId,
        text: &str,
        now: Instant,
        cx: &mut App,
    ) -> Option<(bool, Option<Instant>)> {
        let id = MemberId::Part(message.clone(), part.clone());
        let member = self.members.get_mut(&id)?;
        if let Some(sample) = member.reply.as_mut() {
            let (changed, deadline) = sample.offer(
                text,
                self.reply_mode.expect("a sample belongs to a live reply"),
                now,
            );
            if changed {
                member
                    .state
                    .update(cx, |state, cx| state.update_text(sample.shown(), cx));
            }
            Some((changed, deadline))
        } else {
            member
                .state
                .update(cx, |state, cx| state.update_text(text, cx));
            Some((true, None))
        }
    }

    fn sync_row(
        &mut self,
        message: &Message,
        row: usize,
        now: Instant,
        sync: RowSync,
        cx: &mut App,
    ) -> bool {
        let mut desired = Vec::new();
        let mut unfinished = false;
        let mut next_sample = None;
        let mut visible_change = false;
        match message.info.role {
            Role::User => {
                let id = MemberId::User(message.info.id.clone());
                self.sync_member(&id, Some(&message.plain_text()), row, 0, Author::User, cx);
                desired.push(id);
            }
            Role::Assistant => {
                for (index, part) in message.parts.iter().enumerate() {
                    let part_open = message.info.completed.is_none() && part.time.end.is_none();
                    let mode = self.reply_mode.filter(|_| part_open);
                    if let PartContent::Reasoning { text } = &part.content {
                        let id = MemberId::Reasoning(message.info.id.clone(), part.id.clone());
                        unfinished |= part_open;
                        if mode.is_some() {
                            let entering_live = !self.reasoning.contains_key(&id);
                            let (changed, deadline) = self
                                .reasoning
                                .entry(id.clone())
                                .or_default()
                                .offer_reasoning(text, now);
                            next_sample = earlier_deadline(next_sample, deadline);
                            visible_change |= entering_live || changed;
                        } else {
                            visible_change |= self.reasoning.remove(&id).is_some();
                        }
                        desired.push(id);
                    }
                    if let PartContent::Text { text } = &part.content {
                        let id = MemberId::Part(message.info.id.clone(), part.id.clone());
                        unfinished |= part_open;
                        let existing = self.members.get_mut(&id);
                        let was_retained = existing.is_some();
                        let mut reply = existing.and_then(|member| member.reply.take());
                        if let Some(stream) = mode {
                            let sample = reply.get_or_insert_with(|| {
                                let mut sample = ReplySample::default();
                                if was_retained
                                    && matches!(sync, RowSync::Presentation { keep_visible: true })
                                {
                                    sample.keep_visible(text);
                                }
                                sample
                            });
                            let (changed, deadline) = sample.offer(text, stream, now);
                            next_sample = earlier_deadline(next_sample, deadline);
                            let source = (changed || !was_retained).then(|| sample.shown());
                            self.sync_member(&id, source, row, index, Author::Assistant, cx);
                            self.members.get_mut(&id).expect("synced").reply = reply;
                            visible_change |= changed;
                        } else {
                            let changed =
                                !was_retained || reply.is_some_and(|sample| sample.shown() != text);
                            if changed || matches!(sync, RowSync::Transcript) {
                                self.sync_member(
                                    &id,
                                    Some(text),
                                    row,
                                    index,
                                    Author::Assistant,
                                    cx,
                                );
                            }
                            visible_change |= changed;
                        }
                        desired.push(id);
                    }
                }
            }
            _ => {}
        }
        let id = &message.info.id;
        if unfinished {
            self.unfinished.insert(id.clone());
        } else {
            self.unfinished.remove(id);
        }
        if let Some(deadline) = next_sample {
            self.pending.insert(id.clone(), deadline);
        } else {
            self.pending.remove(id);
        }
        if let Some(previous) = self.rows.insert(message.info.id.clone(), desired.clone()) {
            for id in previous {
                if !desired.contains(&id) {
                    self.remove(&id, cx);
                }
            }
        }
        visible_change
    }

    fn sync_member(
        &mut self,
        id: &MemberId,
        source: Option<&str>,
        row: usize,
        part: usize,
        author: Author,
        cx: &mut App,
    ) {
        let order = ((row as u64) << 32) | part as u64;
        if let Some(member) = self.members.get_mut(id) {
            if let Some(source) = source {
                member
                    .state
                    .update(cx, |state, cx| state.update_text(source, cx));
            }
            if member.order != order {
                if let Err(error) = self
                    .document
                    .set_order(member.state.read(cx).key, order, cx)
                {
                    tracing::warn!(%error, "Markdown selection order could not be updated");
                }
                member.order = order;
            }
            return;
        }
        let state = RetainedText::new(
            self.document.clone(),
            self.keys.clone(),
            source.expect("new Markdown member has a source"),
            Some(Nesting {
                author,
                ..Nesting::default()
            }),
            cx,
        );
        let key = state.read(cx).key;
        let text = state.read(cx).text.clone();
        if let Err(error) = self.document.attach(key, order, &text, cx) {
            tracing::warn!(%error, "Markdown selection could not be attached");
        }
        self.members.insert(
            id.clone(),
            Member {
                state,
                order,
                reply: None,
            },
        );
    }

    fn remove(&mut self, id: &MemberId, cx: &mut App) {
        self.reasoning.remove(id);
        if let Some(member) = self.members.remove(id) {
            self.document.remove(member.state.read(cx).key, cx);
        }
    }
}

fn earlier_deadline(current: Option<Instant>, next: Option<Instant>) -> Option<Instant> {
    match (current, next) {
        (Some(a), Some(b)) => Some(a.min(b)),
        _ => current.or(next),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::base::text::TextViewSelectionPosition;

    #[gpui_kit::test]
    fn rendered_markdown_links_keep_kits_mouse_button_filter(cx: &mut gpui_kit::TestAppContext) {
        use crate::theme::{self, Appearance, Palette};
        use gpui_kit::{
            Context, IntoElement, Modifiers, MouseButton, ParentElement, Render, Styled, Window,
            div, point, px,
        };

        struct Links {
            source: String,
            retained: Option<Entity<RetainedText>>,
        }
        impl Render for Links {
            fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                let text = if let Some(retained) = &self.retained {
                    retained.read(cx).element()
                } else {
                    markdown_view::markdown(
                        "link-test",
                        &self.source,
                        cx.global::<Palette>(),
                        Author::Assistant,
                    )
                };
                div().w(px(400.0)).child(text)
            }
        }

        cx.update(|cx| {
            gpui_kit::init(cx);
            theme::apply(Palette::default_for(Appearance::Dark), cx);
        });
        for retained in [false, true] {
            for nested in [false, true] {
                for button in [MouseButton::Right, MouseButton::Left, MouseButton::Middle] {
                    let url = format!("https://example.org/{retained}/{nested}/{button:?}");
                    let source = format!("{}[example]({url})", if nested { "# " } else { "" });
                    let before = cx.opened_url();
                    let (_, window) = cx.add_window_view(|_, cx| {
                        let retained = retained.then(|| {
                            let document = TextViewSelectionDocument::new();
                            let text = RetainedText::new(
                                document.clone(),
                                Rc::new(Cell::new(1)),
                                &source,
                                Some(Nesting::default()),
                                cx,
                            );
                            document
                                .attach(text.read(cx).key, 0, &text.read(cx).text.clone(), cx)
                                .expect("retained member attaches");
                            text
                        });
                        Links { source, retained }
                    });
                    window.simulate_mouse_down(
                        point(px(10.0), px(10.0)),
                        button,
                        Modifiers::default(),
                    );
                    window.simulate_mouse_up(
                        point(px(10.0), px(10.0)),
                        button,
                        Modifiers::default(),
                    );
                    if button == MouseButton::Right {
                        assert_eq!(
                            window.opened_url(),
                            before,
                            "retained={retained}, nested={nested}"
                        );
                        assert!(!window.has_pending_prompt());
                    } else {
                        assert_eq!(
                            window.opened_url().as_deref(),
                            Some(url.as_str()),
                            "retained={retained}, nested={nested}, button={button:?}"
                        );
                    }
                }
            }
        }
    }

    #[gpui_kit::test]
    fn spoken_text_uses_rendered_markdown_before_the_row_is_painted(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        cx.update(|cx| {
            let mut messages = openchamber_native_core::synthetic::conversation(
                &openchamber_native_core::ids::SessionId::from("spoken"),
                openchamber_native_core::synthetic::ConversationShape::Short,
            );
            let message = &mut messages[1];
            let id = message.info.id.clone();
            message.parts = vec![openchamber_native_core::transcript::Part::text(
                PartId::from("spoken-part"),
                "# Title\n\nUse **bold** and `code`.".to_owned(),
            )];
            let transcript = Transcript::from_history(messages);
            let selection = TranscriptSelection::new(&transcript, cx);
            assert_eq!(
                selection.accessible_text(&id, cx),
                "Title\nUse bold and code.\n"
            );
        });
    }

    #[gpui_kit::test]
    fn an_answer_seal_releases_held_markdown_while_the_turn_is_still_live(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use openchamber_native_core::transcript::{Part, TranscriptEvent};

        cx.update(gpui_kit::init);
        cx.update(|cx| {
            let mut messages = openchamber_native_core::synthetic::conversation(
                &openchamber_native_core::ids::SessionId::from("reply-display"),
                openchamber_native_core::synthetic::ConversationShape::Short,
            );
            let message = &mut messages[1];
            message.info.completed = None;
            let id = message.info.id.clone();
            let raw = "Use **bold** before the question.";
            let mut part = Part::text("answer", raw);
            message.parts = vec![part.clone()];
            let mut transcript = Transcript::from_history(messages);
            let stale = transcript.messages().to_vec();
            let since = transcript.revision();
            let mut selection = TranscriptSelection::with_reply_mode(&transcript, Some(false), cx);
            assert!(selection.assistant_view(&id, &part.id, raw, cx).is_none());
            assert_eq!(selection.accessible_text(&id, cx), "");
            assert_eq!(transcript.message(1).unwrap().plain_text(), raw);

            part.time.end = Some(10);
            let change = transcript.apply(TranscriptEvent::PartUpdated {
                message_id: id.clone(),
                part: part.clone(),
            });
            selection.sync(&transcript, &change, cx);
            let change = transcript.materialize(stale, since);
            selection.sync(&transcript, &change, cx);
            assert!(selection.assistant_view(&id, &part.id, raw, cx).is_some());
            assert_eq!(
                selection.accessible_text(&id, cx),
                "Use bold before the question.\n"
            );
            assert!(selection.next_reply_sample().is_none());
            assert_eq!(transcript.message(1).unwrap().plain_text(), raw);
        });
    }

    #[gpui_kit::test]
    fn growing_custom_blocks_keep_one_child_and_its_selection(cx: &mut gpui_kit::TestAppContext) {
        cx.update(gpui_kit::init);
        let cx = cx.add_empty_window();
        cx.update(|window, cx| {
            let document = TextViewSelectionDocument::new();
            let parent = RetainedText::new(
                document.clone(),
                Rc::new(Cell::new(1)),
                "# first",
                Some(Nesting::default()),
                cx,
            );
            let key = parent.read(cx).key;
            document
                .attach(key, 0, &parent.read(cx).text.clone(), cx)
                .expect("parent attaches");
            let owner = parent.downgrade();
            child(&owner, 0..7, 0, "first", Some(Nesting::default()), cx).expect("child attaches");
            let key = parent
                .read(cx)
                .children
                .values()
                .next()
                .expect("child exists")
                .read(cx)
                .key;
            document.activate(window, cx);
            document
                .select(
                    TextViewSelectionPosition {
                        member: key,
                        offset: 0,
                    },
                    TextViewSelectionPosition {
                        member: key,
                        offset: 5,
                    },
                    cx,
                )
                .expect("selection is valid");
            for source in ["# first next", "# first next again"] {
                parent.update(cx, |parent, cx| parent.update_text(source, cx));
                child(
                    &owner,
                    0..source.len(),
                    0,
                    &source[2..],
                    Some(Nesting::default()),
                    cx,
                )
                .expect("growing child attaches");
                assert_eq!(
                    parent.read(cx).children.len(),
                    1,
                    "streaming does not retain old child versions"
                );
                let current = parent
                    .read(cx)
                    .children
                    .values()
                    .next()
                    .expect("child exists")
                    .read(cx)
                    .key;
                assert_eq!(current, key, "a growing block keeps its identity");
                assert_eq!(document.selected_text(), "first");
            }
        });
    }
}
