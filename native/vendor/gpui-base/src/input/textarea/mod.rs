use std::sync::OnceLock;

use gpui::{App, Context, Entity, IntoElement, RenderOnce, TextAlign, Window};
use regex::Regex;

use super::{InputBaseState, TextareaMode};

/// State for editing ordinary multi-line text.
///
/// This is the shared editing engine in its multi-line kind. Code-editor
/// facilities such as languages, diagnostics, folding, and LSP do not exist on
/// this type — those methods live on [`super::EditorState`].
pub type TextareaState = InputBaseState<TextareaMode>;

impl InputBaseState<TextareaMode> {
    /// Resolve alignment independently for each logical line.
    pub fn line_alignment(mut self, resolve: fn(&str) -> TextAlign, empty: TextAlign) -> Self {
        self.line_align = Some(resolve);
        self.empty_text_align = empty;
        self
    }

    /// Change the alignment of an empty field without replacing its content.
    pub fn set_empty_text_align(&mut self, align: TextAlign, cx: &mut Context<Self>) {
        if self.empty_text_align != align {
            self.empty_text_align = align;
            cx.notify();
        }
    }

    /// Resolve prose by the majority direction of its words.
    pub fn prose_line_alignment(text: &str) -> TextAlign {
        static WORD: OnceLock<Regex> = OnceLock::new();
        static RTL: OnceLock<Regex> = OnceLock::new();
        static CODE_OR_URL: OnceLock<Regex> = OnceLock::new();
        static SPACE: OnceLock<Regex> = OnceLock::new();
        let word = WORD
            .get_or_init(|| Regex::new(r"\p{L}[\p{L}\p{M}\x{200c}]*").expect("valid word pattern"));
        let rtl = RTL.get_or_init(|| {
            Regex::new(concat!(
                r"^[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}",
                r"\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}",
                r"\p{Script=Samaritan}\p{Script=Mandaic}]"
            ))
            .expect("valid RTL script pattern")
        });
        let code_or_url = CODE_OR_URL.get_or_init(|| {
            Regex::new(concat!(
                r"`[^`\n]*`|https?://[^\x{0009}-\x{000d}\x{0020}\x{00a0}",
                r"\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}",
                r"\x{205f}\x{3000}\x{feff}]+"
            ))
            .expect("valid code and URL pattern")
        });
        let space = SPACE.get_or_init(|| {
            Regex::new(concat!(
                r"[\x{0009}-\x{000d}\x{0020}\x{00a0}\x{1680}",
                r"\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}",
                r"\x{205f}\x{3000}\x{feff}]+"
            ))
            .expect("valid whitespace pattern")
        });
        let text = code_or_url.replace_all(text, " ");
        let (rtl_words, words) = space
            .split(&text)
            .filter_map(|token| word.find(token).map(|word| word.as_str()))
            .fold((0, 0), |(rtl_words, words), word| {
                (rtl_words + usize::from(rtl.is_match(word)), words + 1)
            });
        if words > 0 && rtl_words * 2 >= words {
            TextAlign::Right
        } else {
            TextAlign::Left
        }
    }
}

/// An unstyled ordinary multi-line text input.
#[derive(IntoElement)]
pub struct Textarea {
    presentation: super::InlineTokenPresentation,
    state: Entity<TextareaState>,
}

impl Textarea {
    pub fn new(state: &Entity<TextareaState>) -> Self {
        Self {
            state: state.clone(),
            presentation: Default::default(),
        }
    }
    /// The element each atomic token renders as; the input keeps editing and history.
    pub fn token<R: IntoElement>(
        mut self,
        render: impl Fn(&super::InlineTokenContext, &mut Window, &mut App) -> R + 'static,
    ) -> Self {
        self.presentation = self.presentation.token(render);
        self
    }
    /// Open a reference after a completed, unconsumed token click.
    pub fn on_token_click(
        mut self,
        listener: impl Fn(&super::InlineTokenClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.presentation = self.presentation.on_token_click(listener);
        self
    }
    /// Report pointer presence over a token; hover never selects or edits.
    pub fn on_token_hover(
        mut self,
        listener: impl Fn(&super::InlineTokenHoverEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.presentation = self.presentation.on_token_hover(listener);
        self
    }
}

impl RenderOnce for Textarea {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        self.state.update(cx, |state, _| {
            state.set_token_presentation(self.presentation)
        });
        self.state
    }
}
