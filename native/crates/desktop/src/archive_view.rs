//! The archive page: archived sessions with Restore and Delete.
//!
//! A port of `ArchiveView.tsx`'s page layout that replaces the chat area
//! while it is open. A panel at the start lists every archived session and
//! one bucket per project or deleted space, then the rest. Browsing a
//! project shows its archived worktrees above its loose sessions. A search
//! starts in All and can be narrowed to any bucket. A subsession
//! under an archived parent comes back with that parent and is not listed;
//! one archived alone sits under its parent's title.
//!
//! Each opening starts fresh: no query, every session, the first hundred
//! rows. What the page lists (the admitted sessions, their buckets and the
//! rows of the current query and bucket) is built once and kept until the
//! session index, the topology, the query or the bucket changes, so a frame
//! drawn for any other reason resolves no session's project again.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use chrono::{Datelike, Local, TimeZone};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::{
    AnyElement, AppContext, Context, Entity, FontWeight, InteractiveElement, IntoElement,
    ParentElement, Role, SharedString, StatefulInteractiveElement, Styled, Subscription,
    TestSupportExt, Window, div, prelude::FluentBuilder, px,
};
use openchamber_native_core::archive_page::{self, BucketKind, PAGE_SIZE};
use openchamber_native_core::ids::{RuntimeId, SessionId};
use openchamber_native_core::session::SessionRecord;
use openchamber_native_core::session_actions;
use openchamber_native_core::session_index::IndexStatus;
use openchamber_native_core::source_board::relative_age;

use crate::activation::on_activate;
use crate::baseline::CssTextExt;
use crate::chrome::glyph;
use crate::locale::{self, Direction, Strings};
use crate::logical::LogicalStyledExt;
use crate::session_admission::directory_admitted;
use crate::session_management::{RemovalConfirm, RemovalOrigin};
use crate::theme::{Appearance, Palette};
use crate::workspace::Workspace;

const LABEL_SIZE: f32 = 0.843_75;
const LABEL_LINE: f32 = 1.25;
const MICRO_SIZE: f32 = 0.75;
const MICRO_LINE: f32 = 1.0;
const PAGE_WIDTH: f32 = 768.0;
const BUCKET_PANEL_WIDTH: f32 = 256.0;

type BucketKey = (BucketKind, String);

/// What the open page holds between frames.
#[derive(Default)]
pub(crate) struct ArchivePage {
    /// The search field; absent until the toolbar opened the page.
    search: Option<(Entity<InputState>, Subscription)>,
    query: String,
    /// The chosen bucket's key; `None` lists every session.
    bucket: Option<BucketKey>,
    /// How many times Show more was pressed.
    extra_pages: usize,
    /// What the page lists for the current sessions, topology, query and
    /// bucket; `None` until a frame needs it and after any of them changed.
    listing: RefCell<Option<Rc<ArchiveListing>>>,
    /// How many listings were built, so a test can tell a reused one.
    #[cfg(test)]
    built: std::cell::Cell<usize>,
}

/// The page's buckets and rows, owned so they outlive the frame.
struct ArchiveListing {
    /// Every archived session the page admits.
    total: usize,
    buckets: Vec<ListedBucket>,
    /// The chosen bucket, when it still holds a session.
    chosen: Option<BucketKey>,
    worktrees: Vec<ListedWorktree>,
    /// The rows of the query, else of the chosen bucket, else every row.
    rows: Vec<ListedRow>,
}

struct ListedBucket {
    key: BucketKey,
    /// `None` for the translated Other label.
    label: Option<String>,
    count: usize,
}

struct ListedWorktree {
    id: String,
    label: String,
    branch: String,
    at: i64,
    rows: Vec<ListedRow>,
}

struct ListedRow {
    id: SessionId,
    /// Empty for an untitled session.
    title: String,
    subsession: bool,
    /// The parent's title when it shows above this row; empty if untitled.
    parent_above: Option<String>,
    /// The row's project, named while a search mixes projects.
    project: Option<SharedString>,
    writable: bool,
    /// When it was archived, else when it last changed.
    at: i64,
}

impl ArchivePage {
    /// Another server's buckets and matches are not this one's.
    pub(crate) fn switch_runtime(&mut self) {
        self.bucket = None;
        self.extra_pages = 0;
        self.invalidate();
    }

    /// The sessions, their projects or a label may have changed: the next
    /// frame of the page lists anew.
    pub(crate) fn invalidate(&mut self) {
        *self.listing.get_mut() = None;
    }

    fn set_query(&mut self, query: String) {
        if self.query != query {
            if self.query.trim().is_empty() && !query.trim().is_empty() {
                self.bucket = None;
            }
            self.query = query;
            self.extra_pages = 0;
            self.invalidate();
        }
    }

    fn set_bucket(&mut self, bucket: Option<BucketKey>) {
        self.extra_pages = 0;
        if self.bucket != bucket {
            self.bucket = bucket;
            self.invalidate();
        }
    }

    fn visible(&self) -> usize {
        PAGE_SIZE * (self.extra_pages + 1)
    }
}

/// `formatSessionDateLabel`: how long ago today, Yesterday, else the date.
/// The date is written month, day, year in every locale.
fn archive_date(at_ms: i64, strings: &Strings) -> SharedString {
    let now = Local::now();
    let Some(moment) = Local.timestamp_millis_opt(at_ms).single() else {
        return SharedString::default();
    };
    let (today, date) = (now.date_naive(), moment.date_naive());
    if date == today {
        let age = relative_age(now.timestamp_millis(), at_ms);
        return if age.key == "common.relative.justNow" {
            strings.get(age.key)
        } else {
            strings.format(age.key, &[("count", &age.count.to_string())])
        };
    }
    if today.pred_opt() == Some(date) {
        return strings.get("common.date.yesterday");
    }
    let month = strings
        .dates()
        .months
        .get(date.month0() as usize)
        .cloned()
        .unwrap_or_default();
    format!("{month} {} {}", date.day(), date.year()).into()
}

/// When a session was put away, else when it last changed.
fn archived_at(session: &SessionRecord) -> i64 {
    session.time.archived.unwrap_or_else(|| session.recency())
}

fn archive_count_label(count: usize, strings: &Strings) -> SharedString {
    let key = if count == 1 {
        "sessions.archivePage.countSingle"
    } else {
        "sessions.archivePage.countPlural"
    };
    strings.format(key, &[("count", &count.to_string())])
}

impl Workspace {
    /// The toolbar's Archive button opens the page and closes it again.
    pub(crate) fn toggle_archive_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.navigation_revision = self.navigation_revision.wrapping_add(1);
        self.archive_open = !self.archive_open;
        // Every opening starts fresh, and a closed page keeps no query.
        self.session_management.archive = ArchivePage::default();
        if self.archive_open {
            self.source_board_open = false;
            self.scheduled_tasks_open = false;
            let placeholder = locale::strings(cx).get("sessions.archivePage.searchPlaceholder");
            let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
            let subscription = cx.subscribe_in(&input, window, |this, input, event, _, cx| {
                if let InputEvent::Change = event {
                    let query = input.read(cx).value().to_string();
                    this.session_management.archive.set_query(query);
                    cx.notify();
                }
            });
            self.session_management.archive.search = Some((input, subscription));
            self.refresh_archive_sources(window, cx);
        } else {
            self.focus_composer(window, cx);
        }
        cx.notify();
    }

    /// Lists one bucket, or every session for `None`, from its first rows.
    fn select_archive_bucket(&mut self, key: Option<BucketKey>, cx: &mut Context<Self>) {
        self.session_management.archive.set_bucket(key);
        cx.notify();
    }

    fn show_more_archived(&mut self, cx: &mut Context<Self>) {
        self.session_management.archive.extra_pages += 1;
        cx.notify();
    }

    /// What the page lists now, built on the first frame that needs it.
    fn archive_listing(&self) -> Rc<ArchiveListing> {
        let page = &self.session_management.archive;
        if let Some(listing) = page.listing.borrow().as_ref() {
            return listing.clone();
        }
        let listing = Rc::new(self.build_archive_listing());
        #[cfg(test)]
        page.built.set(page.built.get() + 1);
        *page.listing.borrow_mut() = Some(listing.clone());
        listing
    }

    fn build_archive_listing(&self) -> ArchiveListing {
        let page = &self.session_management.archive;
        let sources = &self.session_management.archive_sources;
        let mut owners = self.archive_owners();
        let mut roots = HashMap::new();
        let mut sessions = Vec::new();
        for session in session_actions::archive_page(&self.sessions) {
            let Some(directory) = session.resolved_directory() else {
                continue;
            };
            let owner = owners.owner_of_session(session);
            let visible = directory_admitted(&self.topology, &directory)
                || sources.spaces.contains_key(&directory)
                || (sources.missing.contains(&directory) && owner.is_some());
            if !visible {
                continue;
            }
            if let Some(owner) = owner {
                roots.insert(&session.id, owner.project_root);
            }
            sessions.push(session);
        }
        let buckets = archive_page::buckets(
            &sessions,
            |session| roots.get(&session.id).cloned(),
            |root| self.project_display_label(root).to_string(),
            "",
            &sources.spaces,
            &sources.worktrees,
        );
        // A bucket that emptied since it was chosen lists every session.
        let chosen = page
            .bucket
            .as_ref()
            .and_then(|(kind, key)| buckets.iter().find(|b| b.kind == *kind && b.key == *key));
        let searching = !page.query.trim().is_empty();
        let make_rows = |listed: &[&SessionRecord]| {
            listed
                .iter()
                .enumerate()
                .map(|(index, session)| {
                    let parent_above = archive_page::parent_above(listed, index).map(|parent| {
                        self.sessions
                            .get(parent)
                            .map(|parent| parent.title.clone())
                            .unwrap_or_default()
                    });
                    let space = session
                        .resolved_directory()
                        .and_then(|d| sources.spaces.get(&d));
                    let project = if searching {
                        space.cloned().map(SharedString::from).or_else(|| {
                            roots
                                .get(&session.id)
                                .map(|root| self.project_display_label(root))
                        })
                    } else {
                        None
                    };
                    ListedRow {
                        id: session.id.clone(),
                        title: session.title.clone(),
                        subsession: session.parent_id.is_some(),
                        parent_above,
                        project,
                        writable: self.archive_action_directory(session),
                        at: archived_at(session),
                    }
                })
                .collect()
        };
        let mut worktrees = Vec::new();
        let mut in_tile = HashSet::new();
        if let Some(project) = chosen.filter(|b| !searching && b.kind == BucketKind::Project)
            && let Some(archives) = sources.worktrees.get(&project.key)
        {
            let by_id: HashMap<_, _> = project.sessions.iter().map(|s| (&s.id, *s)).collect();
            for archive in archives {
                let mut members: Vec<_> = archive
                    .session_ids
                    .iter()
                    .filter_map(|id| by_id.get(id).copied())
                    .collect();
                members.sort_by_key(|s| std::cmp::Reverse(archived_at(s)));
                in_tile.extend(members.iter().map(|s| &s.id));
                worktrees.push(ListedWorktree {
                    id: archive.id.clone(),
                    label: archive.label.clone(),
                    branch: archive.branch.clone(),
                    at: archive.archived_at,
                    rows: make_rows(&archive_page::group_by_parent(&members)),
                });
            }
        }
        let listed = if let Some(bucket) = chosen.filter(|_| !in_tile.is_empty()) {
            let loose: Vec<_> = bucket
                .sessions
                .iter()
                .copied()
                .filter(|s| !in_tile.contains(&s.id))
                .collect();
            archive_page::group_by_parent(&loose)
        } else {
            archive_page::rows(&sessions, &page.query, chosen)
        };
        let matches: HashSet<_> = if searching {
            listed.iter().map(|s| &s.id).collect()
        } else {
            HashSet::new()
        };
        ArchiveListing {
            total: sessions.len(),
            chosen: chosen.map(|bucket| (bucket.kind, bucket.key.clone())),
            buckets: buckets
                .iter()
                .map(|bucket| ListedBucket {
                    key: (bucket.kind, bucket.key.clone()),
                    label: (bucket.kind != BucketKind::Other).then(|| bucket.label.clone()),
                    count: if searching {
                        bucket
                            .sessions
                            .iter()
                            .filter(|s| matches.contains(&s.id))
                            .count()
                    } else {
                        bucket.sessions.len()
                    },
                })
                .collect(),
            rows: make_rows(&listed),
            worktrees,
        }
    }

    fn archive_row_writable(&self, runtime: &RuntimeId, id: &SessionId) -> bool {
        self.archive_open
            && *runtime == self.runtime
            && self.sessions.get(id).is_some_and(|s| {
                s.is_archived()
                    && session_actions::restorable_on_its_own(&self.sessions, s)
                    && self.archive_action_directory(s)
            })
    }

    pub(crate) fn removal_allowed_from_archive(&self, confirm: &RemovalConfirm) -> bool {
        if confirm.origin != RemovalOrigin::ArchivePage {
            return true;
        }
        let Some(root) = confirm.targets.first() else {
            return false;
        };
        self.archive_row_writable(&confirm.runtime, root)
            && session_actions::delete_targets(&self.sessions, root) == confirm.targets
            && confirm.targets.iter().all(|id| {
                self.sessions
                    .get(id)
                    .is_some_and(|session| self.archive_action_directory(session))
            })
    }

    fn restore_archive_row(
        &mut self,
        runtime: &RuntimeId,
        id: &SessionId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.archive_row_writable(runtime, id)
            && session_actions::archived_subsessions(&self.sessions, id)
                .iter()
                .all(|child| {
                    self.sessions
                        .get(child)
                        .is_some_and(|s| self.archive_action_directory(s))
                })
        {
            self.restore_sessions(vec![id.clone()], None, false, window, cx);
        }
    }

    fn render_archive_rows(
        &self,
        visible: &[ListedRow],
        in_tile: bool,
        palette: &Palette,
        direction: Direction,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let strings = locale::strings(cx).clone();
        let untitled = strings.get("sessions.sidebar.session.untitled");
        let title_of = |title: &str| -> SharedString {
            if title.is_empty() {
                untitled.clone()
            } else {
                title.to_owned().into()
            }
        };
        let indent = if in_tile { 30.0 } else { 8.0 };
        let mut rows: Vec<AnyElement> = Vec::with_capacity(visible.len());
        for session in visible {
            let id = session.id.clone();
            let title = title_of(session.title.as_str());
            if let Some(parent_title) = &session.parent_above {
                rows.push(
                    div()
                        .pt(px(8.0))
                        .padding_start(direction, px(indent))
                        .padding_end(direction, px(8.0))
                        .truncate()
                        .css_text(MICRO_SIZE, MICRO_LINE, cx)
                        .text_color(palette.muted_foreground)
                        .child(title_of(parent_title.as_str()))
                        .into_any_element(),
                );
            }
            let row_key = format!("archive-row:{id}");
            let group = SharedString::from(format!("{row_key}:hover"));
            let action =
                |name: &str, icon: &'static str, label: SharedString, hover: gpui_kit::Hsla| {
                    let key = format!("archive-{name}:{id}");
                    div()
                        .id(SharedString::from(key.clone()))
                        .group(SharedString::from(key.clone()))
                        .role(Role::Button)
                        .accessibility_id(key.clone())
                        .aria_label(label)
                        .size(px(24.0))
                        .rounded(px(6.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .opacity(0.0)
                        .group_hover(group.clone(), |style| style.opacity(1.0))
                        .focus(|style| style.opacity(1.0))
                        .child(
                            glyph(icon, 14.0, palette.muted_foreground)
                                .group_hover(SharedString::from(key), move |style| {
                                    style.text_color(hover)
                                }),
                        )
                };
            let restore_id = id.clone();
            let delete_id = id.clone();
            let restore_runtime = self.runtime.clone();
            let delete_runtime = self.runtime.clone();
            let restore = session.writable.then(|| {
                on_activate(
                    action(
                        "restore",
                        "inbox-unarchive",
                        strings.format(
                            "sessions.archivePage.restoreSessionAria",
                            &[("title", &title)],
                        ),
                        palette.foreground,
                    ),
                    cx,
                    move |this, window, cx| {
                        this.restore_archive_row(&restore_runtime, &restore_id, window, cx);
                    },
                )
                .test_support()
            });
            let delete = session.writable.then(|| {
                on_activate(
                    action(
                        "delete",
                        "delete-bin",
                        strings.format(
                            "sessions.archivePage.deleteSessionAria",
                            &[("title", &title)],
                        ),
                        palette.error,
                    ),
                    cx,
                    move |this, window, cx| {
                        if this.archive_row_writable(&delete_runtime, &delete_id) {
                            this.request_removal(
                                &delete_id,
                                true,
                                RemovalOrigin::ArchivePage,
                                window,
                                cx,
                            );
                        }
                    },
                )
                .test_support()
            });
            let project = session.project.clone();
            let date = archive_date(session.at, &strings);
            let meta = |text: SharedString| {
                div()
                    .flex_shrink_0()
                    .max_w(px(160.0))
                    .truncate()
                    .css_text(MICRO_SIZE, MICRO_LINE, cx)
                    .text_color(palette.muted_foreground)
                    .child(text)
            };
            rows.push(
                div()
                    .id(SharedString::from(row_key.clone()))
                    .role(Role::ListItem)
                    .accessibility_id(row_key)
                    .aria_label(title.clone())
                    .aria_description(date.clone())
                    .group(group)
                    .h(px(28.0))
                    .padding_start(
                        direction,
                        px(if session.subsession {
                            indent + 16.0
                        } else {
                            indent
                        }),
                    )
                    .padding_end(direction, px(4.0))
                    .rounded(px(6.0))
                    .flex_row_from(direction)
                    .items_center()
                    .gap(px(8.0))
                    .hover(|style| style.bg(palette.hover.opacity(0.4)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .css_text(LABEL_SIZE, LABEL_LINE, cx)
                            .text_color(palette.foreground)
                            .child(title),
                    )
                    .children(project.map(&meta))
                    .child(meta(date))
                    .children(restore)
                    .children(delete)
                    .test_support()
                    .into_any_element(),
            );
        }
        rows
    }

    pub(crate) fn render_archive_page(
        &self,
        palette: &Palette,
        direction: Direction,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let page = &self.session_management.archive;
        let listing = self.archive_listing();
        let count = listing.rows.len();
        let count_label = archive_count_label(count, &strings);
        let empty_label = match self.sessions.status() {
            IndexStatus::Failed if listing.total == 0 && !self.sessions.has_loaded() => {
                strings.get("sessions.sidebar.group.empty.loadFailed")
            }
            _ if listing.total == 0 && !self.sessions.has_loaded() && !self.is_synthetic() => {
                strings.get("sessions.sidebar.group.empty.loadingSessions")
            }
            _ if !page.query.trim().is_empty() => {
                strings.get("sessions.archivePage.empty.noMatches")
            }
            _ => strings.get("sessions.archivePage.empty.noArchived"),
        };
        let visible = &listing.rows[..count.min(page.visible())];
        let rows = self.render_archive_rows(visible, false, palette, direction, cx);
        let mut tiles = Vec::with_capacity(listing.worktrees.len());
        for tree in &listing.worktrees {
            let id = format!("archive-worktree:{}", tree.id);
            let date = archive_date(tree.at, &strings);
            let detail = if tree.branch.is_empty() || tree.branch == tree.label {
                date
            } else {
                format!("{} · {date}", tree.branch).into()
            };
            tiles.push(
                div()
                    .id(SharedString::from(id.clone()))
                    .role(Role::Group)
                    .accessibility_id(id)
                    .aria_label(tree.label.clone())
                    .p(px(4.0))
                    .rounded(px(8.0))
                    .bg(palette.foreground.opacity(match palette.appearance {
                        Appearance::Dark => 0.03,
                        Appearance::Light => 0.04,
                    }))
                    .child(
                        div()
                            .h(px(28.0))
                            .px(px(8.0))
                            .flex_row_from(direction)
                            .items_center()
                            .gap(px(8.0))
                            .child(glyph("worktree", 14.0, palette.muted_foreground))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .css_text(LABEL_SIZE, LABEL_LINE, cx)
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(palette.foreground)
                                    .child(tree.label.clone()),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .css_text(MICRO_SIZE, MICRO_LINE, cx)
                                    .text_color(palette.muted_foreground)
                                    .child(detail),
                            ),
                    )
                    .children(self.render_archive_rows(&tree.rows, true, palette, direction, cx))
                    .test_support(),
            );
        }
        let remaining = count - visible.len();
        let show_more = (remaining > 0).then(|| {
            let label = strings.get("sessions.sidebar.group.showMore");
            let foreground = palette.foreground;
            on_activate(
                div()
                    .id("archive-show-more")
                    .role(Role::Button)
                    .accessibility_id("archive-show-more")
                    .aria_label(label.clone())
                    .mt(px(4.0))
                    .px(px(8.0))
                    .py(px(4.0))
                    .flex_row_from(direction)
                    .cursor_pointer()
                    .css_text(MICRO_SIZE, MICRO_LINE, cx)
                    .text_color(palette.muted_foreground)
                    .hover(move |style| style.text_color(foreground).underline())
                    .child(label),
                cx,
                |this, _, cx| this.show_more_archived(cx),
            )
            .test_support()
        });
        let search = page.search.as_ref().map(|(input, _)| {
            div()
                .id("archive-search")
                .role(Role::Search)
                .accessibility_id("archive-search")
                .flex_1()
                .min_w_0()
                .h(px(32.0))
                .px(px(8.0))
                .rounded(px(8.0))
                .bg(palette.background)
                .border_1()
                .border_color(palette.border)
                .flex_row_from(direction)
                .items_center()
                .gap(px(6.0))
                .child(glyph("search", 14.0, palette.muted_foreground))
                .child(
                    div().flex_1().min_w_0().child(
                        Input::new(input)
                            .appearance(false)
                            .bordered(false)
                            .text_size(gpui_kit::rems(LABEL_SIZE)),
                    ),
                )
                .test_support()
        });
        let panel = self.render_archive_buckets(&listing, palette, direction, cx);
        div()
            .id("archive-page")
            .role(Role::Region)
            .accessibility_id("archive-page")
            .aria_label(strings.get("sessions.archivePage.title"))
            .flex_1()
            .min_w_0()
            .h_full()
            .bg(palette.background)
            .flex_row_from(direction)
            .child(panel)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .flex()
                    .flex_col()
                    .child(
                        div().flex_shrink_0().px(px(24.0)).pt(px(12.0)).child(
                            div()
                                .mx_auto()
                                .w_full()
                                .max_w(px(PAGE_WIDTH))
                                .h(px(32.0))
                                .flex_row_from(direction)
                                .items_center()
                                .gap(px(12.0))
                                .children(search)
                                .when(page.search.is_none(), |this| this.child(div().flex_1()))
                                .child(
                                    div()
                                        .id("archive-count")
                                        .role(Role::Status)
                                        .accessibility_id("archive-count")
                                        .aria_label(count_label.clone())
                                        .flex_shrink_0()
                                        .css_text(MICRO_SIZE, MICRO_LINE, cx)
                                        .text_color(palette.muted_foreground)
                                        .child(count_label),
                                ),
                        ),
                    )
                    .child(
                        div()
                            .id("archive-list")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scroll()
                            .px(px(24.0))
                            .py(px(12.0))
                            .child(
                                div()
                                    .mx_auto()
                                    .w_full()
                                    .max_w(px(PAGE_WIDTH))
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.0))
                                    .when(!tiles.is_empty(), |this| {
                                        this.child(
                                            div()
                                                .flex()
                                                .flex_col()
                                                .gap(px(8.0))
                                                .when(!rows.is_empty(), |group| group.pb(px(12.0)))
                                                .children(tiles),
                                        )
                                    })
                                    .when(rows.is_empty() && listing.worktrees.is_empty(), |this| {
                                        this.child(
                                            div()
                                                .id("archive-empty")
                                                .role(Role::Status)
                                                .accessibility_id("archive-empty")
                                                .aria_label(empty_label.clone())
                                                .py(px(40.0))
                                                .text_center()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .css_text(LABEL_SIZE, LABEL_LINE, cx)
                                                .text_color(palette.muted_foreground)
                                                .child(empty_label),
                                        )
                                    })
                                    .children(rows)
                                    .children(show_more),
                            ),
                    ),
            )
            .into_any_element()
    }

    /// The filter panel: every session, then each bucket with its count.
    fn render_archive_buckets(
        &self,
        listing: &ArchiveListing,
        palette: &Palette,
        direction: Direction,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let hover_fill = palette.hover.opacity(0.5);
        let foreground = palette.foreground;
        let all_count = if self.session_management.archive.query.trim().is_empty() {
            listing.total
        } else {
            listing.rows.len()
        };
        let mut entries: Vec<(Option<BucketKey>, SharedString, usize)> =
            vec![(None, strings.get("sessions.archivePage.all"), all_count)];
        for bucket in &listing.buckets {
            let label = match &bucket.label {
                Some(label) => label.clone().into(),
                None => strings.get("sessions.archivePage.other"),
            };
            entries.push((Some(bucket.key.clone()), label, bucket.count));
        }
        let mut items: Vec<AnyElement> = Vec::with_capacity(entries.len());
        for (index, (key, label, count)) in entries.into_iter().enumerate() {
            let selected = key == listing.chosen;
            let space = matches!(&key, Some((BucketKind::Space, _)));
            let id = format!("archive-bucket:{index}");
            let badge = archive_count_label(count, &strings);
            let item = div()
                .id(SharedString::from(id.clone()))
                .role(Role::Button)
                .accessibility_id(id)
                .aria_label(label.clone())
                .aria_description(badge.clone())
                .aria_selected(selected)
                .h(px(28.0))
                .px(px(8.0))
                .rounded(px(6.0))
                .flex_row_from(direction)
                .items_center()
                .gap(px(8.0))
                .cursor_pointer()
                .css_text(LABEL_SIZE, LABEL_LINE, cx)
                .when(selected, |this| {
                    this.bg(palette.selection).text_color(palette.foreground)
                })
                .when(!selected, |this| {
                    this.text_color(palette.muted_foreground)
                        .hover(move |style| style.bg(hover_fill).text_color(foreground))
                })
                .when(space, |this| {
                    let hint = strings.format("spaces.archive.groupTitle", &[("name", &label)]);
                    this.aria_description(format!("{hint} · {badge}"))
                        .tooltip(move |window, cx| Tooltip::new(hint.clone()).build(window, cx))
                        .child(glyph("instance", 14.0, palette.muted_foreground))
                })
                .child(div().flex_1().min_w_0().truncate().child(label))
                .child(
                    div()
                        .flex_shrink_0()
                        .css_text(MICRO_SIZE, MICRO_LINE, cx)
                        .text_color(palette.muted_foreground)
                        .child(SharedString::from(count.to_string())),
                );
            items.push(
                on_activate(item, cx, move |this, _, cx| {
                    this.select_archive_bucket(key.clone(), cx)
                })
                .test_support()
                .into_any_element(),
            );
        }
        div()
            .relative()
            .w(px(BUCKET_PANEL_WIDTH))
            .flex_shrink_0()
            .h_full()
            .child(
                div()
                    .id("archive-buckets")
                    .role(Role::Group)
                    .accessibility_id("archive-buckets")
                    .aria_label(strings.get("sessions.archivePage.title"))
                    .size_full()
                    .overflow_y_scroll()
                    .p(px(8.0))
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .children(items)
                    .test_support(),
            )
            // The divider toward the list: the panel and the list are both
            // canvases of one tone.
            .child(
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .inset_end(direction, px(0.0))
                    .w(px(1.0))
                    .bg(palette.border),
            )
            .into_any_element()
    }
}

#[cfg(test)]
#[path = "archive_owner_tests.rs"]
mod owner_tests;

#[cfg(test)]
mod tests {
    use gpui_kit::test::TestWindowExt;
    use gpui_kit::{AppContext, ElementId, SharedString, TestAppContext};
    use openchamber_native_core::archive_page;
    use openchamber_native_core::ids::SessionId;
    use openchamber_native_core::session::{SessionPatch, SessionRecord};
    use openchamber_native_core::session_actions;
    use openchamber_native_transport::event::ServerEvent;

    use super::{ArchivePage, archive_date, archived_at};
    use crate::sidebar_item::SidebarItem;
    use crate::workspace_tests::open;

    fn name(id: impl Into<String>) -> ElementId {
        ElementId::Name(SharedString::from(id.into()))
    }

    #[test]
    fn show_more_reveals_a_page_at_a_time_and_a_runtime_switch_starts_over() {
        let mut page = ArchivePage::default();
        assert_eq!(page.visible(), archive_page::PAGE_SIZE);
        page.extra_pages = 2;
        page.bucket = Some((archive_page::BucketKind::Project, "/work/a".to_owned()));
        assert_eq!(page.visible(), 3 * archive_page::PAGE_SIZE);
        page.switch_runtime();
        assert_eq!(page.visible(), archive_page::PAGE_SIZE);
        assert_eq!(page.bucket, None);
    }

    #[test]
    fn a_row_dates_by_its_archive_time_then_its_last_change() {
        let mut session = SessionRecord::new("a", "/p");
        session.time.created = 5;
        assert_eq!(archived_at(&session), 5);
        session.time.updated = 9;
        assert_eq!(archived_at(&session), 9);
        session.time.archived = Some(30);
        assert_eq!(archived_at(&session), 30);
    }

    #[gpui_kit::test]
    fn dates_read_relative_today_and_absolute_before(cx: &mut TestAppContext) {
        let (_, _workspace) = open(cx);
        let strings = cx.read(|cx| crate::locale::strings(cx).clone());
        let now = chrono::Local::now().timestamp_millis();
        // Two days back is neither today nor yesterday in any time zone.
        let old = now - 2 * 86_400_000 - 3_600_000;
        let label = archive_date(old, &strings).to_string();
        let year = chrono::TimeZone::timestamp_millis_opt(&chrono::Local, old)
            .single()
            .map(|moment| chrono::Datelike::year(&moment).to_string())
            .expect("a local time");
        assert!(label.ends_with(&year), "{label} ends with the year");
        assert_ne!(label, strings.get("common.date.yesterday").to_string());
    }

    #[gpui_kit::test]
    fn the_listing_is_built_once_until_its_inputs_change(cx: &mut TestAppContext) {
        let (window, workspace) = open(cx);
        let built = |cx: &mut TestAppContext| {
            cx.read(|cx| workspace.read(cx).session_management.archive.built.get())
        };
        // Runs `change` on the workspace, draws a frame and says how many
        // listings that built.
        let frame = |cx: &mut TestAppContext,
                     change: &dyn Fn(
            &mut crate::workspace::Workspace,
            &mut gpui_kit::Window,
            &mut gpui_kit::Context<crate::workspace::Workspace>,
        )| {
            let before = built(cx);
            cx.update_window(window, |_, window, cx| {
                workspace.update(cx, |state, cx| change(state, window, cx));
                window.render_frame(cx);
            })
            .expect("window is open");
            built(cx) - before
        };
        assert_eq!(
            frame(cx, &|state, window, cx| state
                .toggle_archive_page(window, cx)),
            1,
            "the first frame of the page lists"
        );
        for _ in 0..3 {
            assert_eq!(
                frame(cx, &|_, _, cx| cx.notify()),
                0,
                "a frame drawn for another reason reuses the listing"
            );
        }
        cx.read(|cx| {
            let state = workspace.read(cx);
            assert!(
                std::rc::Rc::ptr_eq(&state.archive_listing(), &state.archive_listing()),
                "two reads share one listing"
            );
        });
        assert_eq!(frame(cx, &|_, _, cx| cx.notify()), 0);
        let query = |state: &mut crate::workspace::Workspace, text: &str| {
            state.session_management.archive.set_query(text.to_owned());
        };
        assert_eq!(
            frame(cx, &|state, _, cx| {
                query(state, "relay");
                cx.notify();
            }),
            1,
            "a new query lists anew"
        );
        assert_eq!(
            frame(cx, &|state, _, cx| {
                query(state, "relay");
                cx.notify();
            }),
            0,
            "the same query does not"
        );
        assert_eq!(
            frame(cx, &|state, _, cx| {
                state.select_archive_bucket(
                    Some((
                        archive_page::BucketKind::Project,
                        "/no/such/project".to_owned(),
                    )),
                    cx,
                )
            }),
            1,
            "a new bucket lists anew"
        );
        assert_eq!(
            frame(cx, &|state, _, cx| state.show_more_archived(cx)),
            0,
            "Show more reveals rows of the same listing"
        );
        // A session is archived elsewhere: the index changed.
        let session = cx.read(|cx| {
            workspace
                .read(cx)
                .sessions
                .active()
                .first()
                .map(|session| session.id.clone())
                .expect("the fixture has sessions")
        });
        assert_eq!(
            frame(cx, &|state, window, cx| {
                state.apply_server_events(
                    vec![ServerEvent::SessionPatched {
                        session_id: session.clone(),
                        patch: SessionPatch {
                            archived: Some(Some(11)),
                            ..SessionPatch::default()
                        },
                    }],
                    window,
                    cx,
                );
            }),
            1,
            "an index change lists anew"
        );
        // Projects, worktrees and labels reach the page through the sidebar
        // rebuild they already cause.
        assert_eq!(
            frame(cx, &|state, _, cx| {
                state.rebuild_sidebar();
                cx.notify();
            }),
            1,
            "a topology change lists anew"
        );
    }

    #[gpui_kit::test]
    fn the_page_lists_buckets_and_a_bucket_narrows_the_list(cx: &mut TestAppContext) {
        let (window, workspace) = open(cx);
        // Archive the first two listed sessions that belong to a project.
        let targets: Vec<SessionId> = cx.read(|cx| {
            let state = workspace.read(cx);
            let mut targets: Vec<SessionId> = Vec::new();
            for item in &state.sidebar_items {
                let SidebarItem::Session {
                    session_id,
                    depth: 0,
                    ..
                } = item
                else {
                    continue;
                };
                let owned = state
                    .sessions
                    .get(session_id)
                    .and_then(SessionRecord::resolved_directory)
                    .and_then(|directory| state.project_of_directory(&directory))
                    .is_some();
                if owned && state.session_admitted(session_id) && !targets.contains(session_id) {
                    targets.push(session_id.clone());
                }
                if targets.len() == 2 {
                    break;
                }
            }
            targets
        });
        assert_eq!(targets.len(), 2);
        cx.update_window(window, |_, window, cx| {
            workspace.update(cx, |state, cx| {
                let events = targets
                    .iter()
                    .enumerate()
                    .map(|(index, id)| ServerEvent::SessionPatched {
                        session_id: id.clone(),
                        patch: SessionPatch {
                            archived: Some(Some(10 + index as i64)),
                            ..SessionPatch::default()
                        },
                    })
                    .collect();
                state.apply_server_events(events, window, cx);
                state.toggle_archive_page(window, cx);
            });
            window.render_frame(cx);
            assert!(window.try_find(name("archive-search")).is_some());
            assert!(window.try_find(name("archive-bucket:0")).is_some());
        })
        .expect("window is open");
        // What the page lists, and how the core buckets it.
        let (listed, first_bucket) = cx.read(|cx| {
            let state = workspace.read(cx);
            let sessions: Vec<&SessionRecord> = session_actions::archive_page(&state.sessions)
                .into_iter()
                .filter(|session| state.session_admitted(&session.id))
                .collect();
            let buckets = archive_page::buckets(
                &sessions,
                |session| {
                    session
                        .resolved_directory()
                        .and_then(|d| state.project_of_directory(&d))
                },
                |root| state.project_display_label(root).to_string(),
                "Other",
                &Default::default(),
                &Default::default(),
            );
            let first: Vec<SessionId> = buckets
                .first()
                .map(|bucket| bucket.sessions.iter().map(|row| row.id.clone()).collect())
                .unwrap_or_default();
            (
                sessions
                    .iter()
                    .map(|row| row.id.clone())
                    .collect::<Vec<_>>(),
                first,
            )
        });
        assert!(targets.iter().all(|id| listed.contains(id)));
        assert!(!first_bucket.is_empty(), "the first bucket holds sessions");
        cx.update_window(window, |_, window, cx| {
            for id in &listed {
                assert!(
                    window.try_find(name(format!("archive-row:{id}"))).is_some(),
                    "every archived session lists at first"
                );
            }
            window.click(name("archive-bucket:1"), cx);
            window.render_frame(cx);
            for id in &listed {
                assert_eq!(
                    window.try_find(name(format!("archive-row:{id}"))).is_some(),
                    first_bucket.contains(id),
                    "the chosen bucket lists only its own sessions"
                );
            }
            // Closing forgets the bucket.
            workspace.update(cx, |state, cx| {
                state.toggle_archive_page(window, cx);
                state.toggle_archive_page(window, cx);
            });
            window.render_frame(cx);
            for id in &listed {
                assert!(window.try_find(name(format!("archive-row:{id}"))).is_some());
            }
        })
        .expect("window is open");
    }
}
