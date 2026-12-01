//! The assistant answer's presentation policy, shared in behavior with `streamTextCommit.ts`.

use std::borrow::Cow;
use std::time::{Duration, Instant};

const SAMPLE_INTERVAL: Duration = Duration::from_millis(400);
const BLOCK_HOLD: usize = 1500;
const LINE_HOLD: usize = 320;

#[derive(Debug, Default)]
pub struct ReplySample {
    shown: String,
    sampled_at: Option<Instant>,
}

impl ReplySample {
    pub fn shown(&self) -> &str {
        &self.shown
    }

    /// Only used when a previously non-live answer becomes live again.
    pub fn keep_visible(&mut self, source: &str) {
        self.shown = source.to_owned();
    }

    /// Returns a deadline if the current source still needs sampling. A later
    /// sample reads the then-current transcript; the raw source is never queued here.
    pub fn offer(&mut self, source: &str, stream: bool, now: Instant) -> (bool, Option<Instant>) {
        self.offer_with(source, now, |source| {
            Cow::Borrowed(if stream {
                source
            } else {
                completed_blocks(source)
            })
        })
    }

    /// Reasoning always reveals completed blocks, regardless of answer mode.
    pub fn offer_reasoning(&mut self, source: &str, now: Instant) -> (bool, Option<Instant>) {
        self.offer_with(source, now, |source| {
            let mut cleaned = crate::tool_shells::clean_reasoning(source);
            cleaned.truncate(completed_blocks(&cleaned).len());
            Cow::Owned(cleaned)
        })
    }

    fn offer_with<'a>(
        &mut self,
        source: &'a str,
        now: Instant,
        visible: impl FnOnce(&'a str) -> Cow<'a, str>,
    ) -> (bool, Option<Instant>) {
        if source == self.shown {
            return (false, None);
        }
        if let Some(deadline) = self.sampled_at.map(|at| at + SAMPLE_INTERVAL)
            && now < deadline
        {
            return (false, Some(deadline));
        }
        self.sampled_at = Some(now);
        let visible = visible(source);
        if visible == self.shown
            || self.shown.starts_with(visible.as_ref())
            // Compare lengths as the shared client does for a replacement.
            || (!visible.starts_with(&self.shown)
                && visible.encode_utf16().count() < self.shown.encode_utf16().count())
        {
            return (false, None);
        }
        self.shown.clear();
        self.shown.push_str(&visible);
        (true, None)
    }
}

fn left_margin(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches(' ');
    (line.len() - rest.len() <= 3).then_some(rest)
}

fn fence(line: &str) -> Option<(u8, usize)> {
    let line = left_margin(line)?;
    let marker = *line.as_bytes().first()?;
    if !matches!(marker, b'`' | b'~') {
        return None;
    }
    let count = line.bytes().take_while(|byte| *byte == marker).count();
    (count >= 3).then_some((marker, count))
}

// The web rules use JavaScript trim and \s, including the BOM but not NEL.
fn space(ch: char) -> bool {
    ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{0085}')
}

fn heading(line: &str) -> bool {
    left_margin(line).is_some_and(|line| {
        let count = line.bytes().take_while(|byte| *byte == b'#').count();
        (1..=6).contains(&count) && line[count..].starts_with(space)
    })
}

fn title(line: &str) -> bool {
    if heading(line) {
        return true;
    }
    let Some(line) = left_margin(line) else {
        return false;
    };
    let line = line.trim_end_matches(space);
    let line = line.strip_suffix(':').unwrap_or(line);
    let body = line.strip_prefix("**").or_else(|| line.strip_prefix("__"));
    let body = body.and_then(|body| body.strip_suffix("**").or_else(|| body.strip_suffix("__")));
    body.is_some_and(|body| {
        !body.is_empty()
            && !body.starts_with(['*', '_'])
            && !body
                .chars()
                .skip(1)
                .any(|ch| matches!(ch, '\r' | '\u{2028}' | '\u{2029}'))
    })
}

fn list_item(line: &str) -> bool {
    let line = line.trim_start_matches(space);
    let count = line.bytes().take_while(u8::is_ascii_digit).count();
    match line.as_bytes().get(count) {
        Some(b'-' | b'*' | b'+') if count == 0 => line[1..].starts_with(space),
        Some(b'.' | b')') if count > 0 => line[count + 1..].starts_with(space),
        _ => false,
    }
}

/// The visible prefix of unfinished Markdown. Shared by answers and reasoning.
fn completed_blocks(source: &str) -> &str {
    let mut lines = source.split_inclusive('\n').peekable();
    let mut open_fence = None;
    let mut content_lines = 0;
    let mut lone_title = false;
    let mut end = 0;
    let mut committed = 0;
    while let Some(complete) = lines.next() {
        let Some(line) = complete.strip_suffix('\n') else {
            break;
        };
        end += complete.len();
        let marker = fence(line);
        let blank = line.trim_matches(space).is_empty();
        if !blank {
            content_lines += 1;
            lone_title = content_lines == 1 && title(line);
        }
        let boundary = if let Some((character, count)) = open_fence {
            let closed = marker.is_some_and(|(c, n)| {
                character == c && count <= n && line.trim_matches(space).len() == n
            });
            if closed {
                open_fence = None;
            }
            closed
        } else if marker.is_some() {
            open_fence = marker;
            false
        } else {
            blank
                || lines.peek().is_some_and(|next| {
                    let next = next.strip_suffix('\n').unwrap_or(next);
                    list_item(next) || heading(next)
                })
        };
        if boundary {
            if content_lines != 0 && !lone_title {
                committed = end;
            }
            content_lines = 0;
        }
    }
    if source[committed..]
        .encode_utf16()
        .take(BLOCK_HOLD + 1)
        .count()
        <= BLOCK_HOLD
    {
        return &source[..committed];
    }
    let line_start = source.rfind('\n').map_or(0, |i| i + 1);
    let held = &source[line_start..];
    if held.encode_utf16().take(LINE_HOLD + 1).count() <= LINE_HOLD {
        return &source[..line_start];
    }
    let mut sentence_end = None;
    let mut chars = held.char_indices().peekable();
    while let Some((_, ch)) = chars.next() {
        if !matches!(ch, '.' | '!' | '?' | '…') {
            continue;
        }
        if chars
            .peek()
            .is_some_and(|&(_, next)| matches!(next, ')' | '"' | '\'' | '»' | '”' | '’'))
        {
            chars.next();
        }
        if let Some((index, next)) = chars.peek().copied()
            && space(next)
        {
            sentence_end = Some(index + next.len_utf8());
        }
    }
    sentence_end
        .or_else(|| held.rfind(' ').filter(|index| *index > 0).map(|i| i + 1))
        .map_or(source, |end| &source[..line_start + end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reasoning_samples_match_shared_cleanup_then_reveal() {
        // Expected values from cleanReasoningText in ReasoningPart.tsx
        // followed by the shared commitStreamedText.
        let corpus = [
            (
                "Short unfinished thought.\n\nHeld tail.",
                "",
                "Short unfinished thought.\nHeld tail.",
            ),
            (
                ">\tCheck the **cache**.\n> \n> Draft tail.",
                "",
                "Check the **cache**.\nDraft tail.",
            ),
            (
                "Compare the rows.\n\u{200b}\n- First match\n- Unfinished item",
                "Compare the rows.\n- First match\n",
                "Compare the rows.\n- First match\n- Unfinished item",
            ),
            (
                "# Plan\n\nUse the existing parser.",
                "",
                "# Plan\nUse the existing parser.",
            ),
            (
                "Check output.\n```text\nready\n```\nTail",
                "Check output.\n```text\nready\n```\n",
                "Check output.\n```text\nready\n```\nTail",
            ),
            (
                "Check result.\n\u{00ad}\n# Next",
                "Check result.\n",
                "Check result.\n# Next",
            ),
            ("A final fragment.", "", "A final fragment."),
        ];
        let now = Instant::now();
        for (raw, live, sealed) in corpus {
            let mut sample = ReplySample::default();
            assert_eq!(
                sample.offer_reasoning(raw, now),
                (!live.is_empty(), None),
                "{raw:?}"
            );
            assert_eq!(sample.shown(), live, "{raw:?}");
            assert_eq!(crate::tool_shells::clean_reasoning(raw), sealed, "{raw:?}");
        }
    }

    #[test]
    fn completed_markdown_boundaries_match_the_shared_reveal() {
        for (source, expected) in [
            ("", ""),
            ("The plan ab", ""),
            ("First line.\nSecond li", ""),
            ("First paragraph.\n\nSecond par", "First paragraph.\n\n"),
            ("- one\n- tw", "- one\n"),
            ("1. one\n  more of one\n2. tw", "1. one\n  more of one\n"),
            ("```py\nprint('a')\n\nprint('b')\n", ""),
            ("```py\nprint('a')\n```\nAfter", "```py\nprint('a')\n```\n"),
            ("Intro.\n\n## Plan\n\nStep one is", "Intro.\n\n"),
            ("Intro.\n\n**Plan**\n\nStep one is", "Intro.\n\n"),
            (
                "Intro.\n\n## Plan\n\nStep one.\n\n",
                "Intro.\n\n## Plan\n\nStep one.\n\n",
            ),
            (
                "| A | B |\n| --- | --- |\n| α | עברית |\n\nnext",
                "| A | B |\n| --- | --- |\n| α | עברית |\n\n",
            ),
        ] {
            assert_eq!(completed_blocks(source), expected, "{source:?}");
        }
        let words = "word ".repeat(320);
        assert_eq!(completed_blocks(&format!("{words}tail")), words);
        let sentences = "جملة عربية مكتملة… ”and a sentence.” ".repeat(50);
        assert_eq!(completed_blocks(&format!("{sentences}tail")), sentences);
        let token = "λ".repeat(1600);
        assert_eq!(completed_blocks(&token), token);
    }

    #[test]
    fn first_nonempty_sample_is_immediate_and_off_keeps_the_visible_prefix() {
        let start = Instant::now();
        let mut sample = ReplySample::default();
        assert_eq!(sample.offer("", true, start), (false, None));
        assert_eq!(sample.offer("Draft", true, start), (true, None));
        let deadline = start + SAMPLE_INTERVAL;
        assert_eq!(
            sample.offer("Draft still growing", false, start),
            (false, Some(deadline))
        );
        assert_eq!(
            sample.offer("Draft still growing", false, deadline),
            (false, None)
        );
        assert_eq!(sample.shown(), "Draft");
        assert_eq!(
            sample.offer("Draft finished.\n\n", false, deadline + SAMPLE_INTERVAL),
            (true, None)
        );
        assert_eq!(sample.shown(), "Draft finished.\n\n");
        let mut another_part = ReplySample::default();
        assert_eq!(another_part.offer("New reply", false, start), (false, None));
        assert!(another_part.shown().is_empty());
    }
}
