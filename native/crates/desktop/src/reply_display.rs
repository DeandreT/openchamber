//! Sample the authoritative transcript at the next needed presentation deadline.

use std::time::Instant;

use gpui_kit::{App, Context, Entity};
use openchamber_native_core::ids::{PartId, SessionId};
use openchamber_native_core::transcript::Role;

use crate::transcript_selection::TranscriptSelection;
use crate::workspace::{OpenSession, Workspace};

impl Workspace {
    pub(crate) fn stream_responses(&self) -> bool {
        self.stream_responses.unwrap_or_default()
    }

    pub(crate) fn show_stream_responses(&mut self, stream: bool, cx: &mut Context<Self>) {
        self.stream_responses_revision += 1;
        if let Some(settings) = self.send_catalog.settings.as_mut() {
            settings.stream_responses = Some(stream);
        }
        let previous = self.stream_responses.replace(stream);
        if previous.unwrap_or_default() == stream {
            return;
        }
        let live: Vec<_> = self
            .open_sessions
            .keys()
            .filter(|id| self.is_streaming(id))
            .cloned()
            .collect();
        for id in live {
            self.refresh_reply_mode(&id, cx);
        }
    }

    pub(crate) fn refresh_reply_mode(&mut self, id: &SessionId, cx: &mut Context<Self>) {
        let mode = self.is_streaming(id).then(|| self.stream_responses());
        let Some(open) = self.open_sessions.get(id) else {
            return;
        };
        let rows = open.selection.update(cx, |selection, cx| {
            selection.set_reply_mode(&open.transcript, mode, cx)
        });
        open.remeasure_reply_rows(rows);
        self.schedule_reply_sample(id, cx);
    }

    pub(crate) fn schedule_reply_sample(&mut self, id: &SessionId, cx: &mut Context<Self>) {
        let Some(open) = self.open_sessions.get_mut(id) else {
            return;
        };
        let deadline = open.selection.read(cx).next_reply_sample();
        if open.reply_sample.as_ref().map(|(at, _)| *at) == deadline {
            return;
        }
        open.reply_sample = deadline.map(|at| {
            let id = id.clone();
            let owner = open.selection.downgrade();
            let executor = cx.background_executor();
            let timer = executor.timer(at.saturating_duration_since(executor.now()));
            (
                at,
                cx.spawn(async move |this, cx| {
                    timer.await;
                    let Some(owner) = owner.upgrade() else {
                        return;
                    };
                    let _ = this.update(cx, |this, cx| this.sample_replies(&id, &owner, at, cx));
                }),
            )
        });
    }

    fn sample_replies(
        &mut self,
        id: &SessionId,
        selection: &Entity<TranscriptSelection>,
        at: Instant,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = self.open_sessions.get_mut(id).filter(|open| {
            &open.selection == selection
                && open
                    .reply_sample
                    .as_ref()
                    .is_some_and(|(deadline, _)| *deadline == at)
        }) else {
            return;
        };
        open.reply_sample = None;
        let rows = open.selection.update(cx, |selection, cx| {
            selection.sample_replies(&open.transcript, cx)
        });
        if open.remeasure_reply_rows(rows) {
            cx.notify();
        }
        self.schedule_reply_sample(id, cx);
    }
}

impl OpenSession {
    pub(crate) fn sync_reply_delta(
        &self,
        row: usize,
        part_id: &PartId,
        cx: &mut App,
    ) -> Option<bool> {
        let message = self.transcript.message(row)?;
        if message.info.role != Role::Assistant {
            return None;
        }
        let part = message.parts.iter().find(|part| &part.id == part_id)?;
        let changed = self.selection.update(cx, |selection, cx| {
            selection.sync_reply_delta(&message.info.id, part_id, &part.content, cx)
        })?;
        if changed {
            self.list.remeasure_items(row..row + 1);
        }
        Some(changed)
    }

    fn remeasure_reply_rows(&self, rows: Vec<usize>) -> bool {
        let changed = !rows.is_empty();
        for row in rows {
            self.list.remeasure_items(row..row + 1);
        }
        changed
    }
}
