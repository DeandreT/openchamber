//! Search marks on the retained Markdown views of indexed messages.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use gpui_kit::base::text::{RangeHighlight, RenderedText, TextViewState};
use gpui_kit::{App, Entity, EntityId, Hsla, WeakEntity};
use openchamber_native_core::ids::MessageId;
use openchamber_native_transport::message_search::SearchHit;

use crate::theme::Palette;
use crate::transcript_selection::TranscriptSelection;

pub(super) fn terms(query: &str) -> Vec<String> {
    query
        .split_whitespace()
        .filter(|word| word.chars().count() >= super::MIN_TERM_LENGTH)
        .map(str::to_lowercase)
        .collect()
}

/// Kit takes byte ranges of the rendered text. A lowercase character can
/// have a different byte length or expand into several characters.
fn term_ranges(text: &str, terms: &[String]) -> Vec<Range<usize>> {
    let lower = text.to_lowercase();
    let mut matches: Vec<_> = terms
        .iter()
        .flat_map(|term| {
            lower
                .match_indices(term.as_str())
                .map(|(start, word)| start..start + word.len())
        })
        .collect();
    if matches.is_empty() || text.is_ascii() || text == lower {
        return matches;
    }
    let mut source = Vec::with_capacity(lower.len());
    for (start, ch) in text.char_indices() {
        let length: usize = ch.to_lowercase().map(char::len_utf8).sum();
        source.extend(std::iter::repeat_n(start, length));
    }
    for range in &mut matches {
        let last = source[range.end - 1];
        *range = source[range.start]..text.ceil_char_boundary(last + 1);
    }
    matches
}

#[derive(Default)]
pub(super) struct SearchHighlights {
    terms: Vec<String>,
    messages: HashSet<MessageId>,
    painted: HashMap<EntityId, (WeakEntity<TextViewState>, RenderedText, Hsla)>,
}

impl SearchHighlights {
    pub(super) fn new(terms: Vec<String>, hits: &[SearchHit]) -> Self {
        Self {
            terms,
            messages: hits
                .iter()
                .filter(|hit| !hit.reasoning)
                .map(|hit| hit.message.clone())
                .collect(),
            painted: HashMap::new(),
        }
    }

    pub(super) fn paint(
        &mut self,
        message: &MessageId,
        current: bool,
        selection: &Entity<TranscriptSelection>,
        palette: &Palette,
        cx: &mut App,
    ) {
        if !self.messages.contains(message) {
            return;
        }
        // Kit keeps the glyph foreground. Use the reference's primary tint
        // and strengthen it on the current message while keeping text legible.
        let fill = palette.primary.opacity(if current { 0.6 } else { 0.3 });
        for view in selection.read(cx).text_states(message, cx) {
            let rendered = view.read(cx).rendered_text();
            if self
                .painted
                .get(&view.entity_id())
                .is_some_and(|(_, text, color)| text == &rendered && *color == fill)
            {
                continue;
            }
            let marks = term_ranges(rendered.as_str(), &self.terms)
                .into_iter()
                .map(|range| RangeHighlight::new(range, fill));
            if let Err(error) = view.update(cx, |view, cx| view.set_range_highlights(marks, cx)) {
                tracing::warn!(%error, "transcript search ranges could not be painted");
            }
            self.painted
                .insert(view.entity_id(), (view.downgrade(), rendered, fill));
        }
    }

    pub(super) fn clear(&mut self, cx: &mut App) {
        for (_, (view, _, _)) in self.painted.drain() {
            if let Some(view) = view.upgrade() {
                view.update(cx, |view, cx| view.clear_range_highlights(cx));
            }
        }
        self.terms.clear();
        self.messages.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_use_byte_offsets_of_the_original_rendered_text() {
        let text = "İstanbul · 日本語 · İSTANBUL";
        let found: Vec<_> = term_ranges(text, &terms("ab stan 日本語"))
            .into_iter()
            .map(|range| &text[range])
            .collect();
        assert_eq!(found, ["stan", "STAN", "日本語"]);
        assert_eq!(term_ranges("XİY", &terms("xi\u{307}y")), [0..4]);
    }
}
