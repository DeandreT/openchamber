//! Drawing of Settings → Agents: the sidebar list and the editor with its
//! permissions section. The state and writes live in `agents_settings.rs`.

use std::rc::Rc;

use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, NumberInput, Textarea};
use gpui_kit::component::menu::{ContextMenuExt, DropdownMenu, PopupMenu, PopupMenuItem};
use gpui_kit::component::searchable_list::SearchableVec;
use gpui_kit::component::select::Select;
use gpui_kit::component::{Sizable, Size, Theme, WindowExt};
use gpui_kit::{
    AnyElement, App, AppContext, Context, FontWeight, InteractiveElement, IntoElement,
    ParentElement, Render, Role, SharedString, StatefulInteractiveElement, Styled, TestSupportExt,
    Toggled, WeakEntity, Window, div, prelude::FluentBuilder, px, rgb,
};
use openchamber_native_core::agent_permission::{
    EFFECTS, PermissionEffect, effective_effect, key_label, supports_patterns, tool_keys,
};
use openchamber_native_core::search_rank::matches_rank_query;
use openchamber_native_core::send_config::AgentMode;
use openchamber_native_transport::agents_config::{AgentSource, SettingsAgent};
use openchamber_native_transport::mcp::McpConnection;

use crate::activation::on_activate;
use crate::agents_settings::{AgentsPage, COLOR_PRESETS, Choice, Picker, is_hex_color};
use crate::baseline::CssTextExt;
use crate::chrome::glyph;
use crate::locale::{self, Direction};
use crate::logical::LogicalStyledExt;
use crate::settings_controls::{
    Load, field_row, focus_handle, helper, info_hint, load_failed, section_with_info,
};
use crate::settings_navigation::Page;
use crate::theme::Palette;

type Pick<V> = Rc<dyn Fn(&mut AgentsPage, V, &mut Window, &mut Context<AgentsPage>)>;

type SwatchAction = Box<dyn Fn(&mut AgentsPage, &mut Window, &mut Context<AgentsPage>)>;

fn hex_rgb(hex: &str) -> u32 {
    u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0x808080)
}

fn effect_label(effect: PermissionEffect) -> &'static str {
    match effect {
        PermissionEffect::Allow => "settings.agents.page.permissionsEditor.action.allow",
        PermissionEffect::Ask => "settings.agents.page.permissionsEditor.action.ask",
        PermissionEffect::Deny => "settings.agents.page.permissionsEditor.action.deny",
    }
}

fn mode_icon(mode: Option<AgentMode>) -> Option<&'static str> {
    match mode? {
        AgentMode::Primary => Some("ai-agent"),
        AgentMode::All => Some("ai-agent-fill"),
        AgentMode::Subagent => Some("robot"),
    }
}

/// The rename dialog above Settings (`Dialog` with Cancel and Rename).
pub(crate) fn open_rename_dialog(page: WeakEntity<AgentsPage>, window: &mut Window, cx: &mut App) {
    window.open_dialog(cx, move |dialog, _, cx| {
        let Some(this) = page.upgrade() else {
            return dialog;
        };
        let strings = locale::strings(cx).clone();
        let direction = strings.direction();
        let Some(rename) = this.read(cx).rename.as_ref() else {
            return dialog;
        };
        let input = rename.input.clone();
        let agent = rename.agent.clone();
        let (on_cancel, on_rename, on_close) = (page.clone(), page.clone(), page.clone());
        dialog
            .w(px(440.0))
            .on_close(move |_, _, cx| {
                let _ = on_close.update(cx, |this, cx| {
                    this.rename = None;
                    cx.notify();
                });
            })
            .title(strings.get("settings.agents.sidebar.renameDialog.title"))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(helper(
                        strings.format(
                            "settings.agents.sidebar.renameDialog.description",
                            &[("name", &agent)],
                        ),
                        cx,
                    ))
                    .child(
                        Input::new(&input)
                            .id("agents-rename-input")
                            .accessibility_id("agents-rename-input")
                            .aria_label(
                                strings.get("settings.agents.sidebar.renameDialog.placeholder"),
                            ),
                    ),
            )
            .footer(
                div()
                    .w_full()
                    .flex_row_from(direction)
                    .justify_line_end()
                    .gap(px(8.0))
                    .child(
                        Button::new("agents-rename-cancel")
                            .ghost()
                            .with_size(Size::Small)
                            .child(strings.get("settings.common.actions.cancel"))
                            .on_click(move |_, window, cx| {
                                let _ = on_cancel.update(cx, |this, cx| {
                                    this.rename = None;
                                    cx.notify();
                                });
                                window.close_dialog(cx);
                            }),
                    )
                    .child(
                        Button::new("agents-rename-confirm")
                            .primary()
                            .with_size(Size::Small)
                            .child(strings.get("settings.common.actions.rename"))
                            .on_click(move |_, window, cx| {
                                let _ = on_rename.update(cx, |this, cx| this.rename(window, cx));
                            }),
                    ),
            )
    });
}

impl AgentsPage {
    fn icon_button(
        &mut self,
        id: SharedString,
        icon: &'static str,
        label: SharedString,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        let palette = cx.global::<Palette>().clone();
        let focus = focus_handle(&mut self.focus, &id, cx);
        on_activate(
            div()
                .id(id.clone())
                .accessibility_id(id)
                .role(Role::Button)
                .aria_label(label)
                .track_focus(&focus)
                .tab_index(0)
                .size(px(24.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(5.0))
                .cursor_pointer()
                .hover(move |style| style.bg(palette.hover))
                .child(glyph(icon, 14.0, palette.muted_foreground)),
            cx,
            action,
        )
        .test_support()
        .into_any_element()
    }

    fn button(
        &mut self,
        id: &'static str,
        label: SharedString,
        enabled: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        on_activate(
            gpui_kit::base::Button::new(id)
                .accessibility_id(id)
                .accessibility_label(label.clone())
                .disabled(!enabled)
                .h(gpui_kit::rems(1.75))
                .px(px(8.0))
                .rounded(px(7.0))
                .child(label),
            cx,
            action,
        )
        .into_any_element()
    }

    /// A short segmented choice (`SettingsChipGroup`).
    fn chips(
        &mut self,
        id: &str,
        aria: SharedString,
        options: Vec<(String, SharedString)>,
        selected: &str,
        cx: &mut Context<Self>,
        on_pick: Pick<String>,
    ) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let mut group = div()
            .id(SharedString::from(format!("{id}-group")))
            .role(Role::Group)
            .aria_label(aria)
            .flex_row_from(direction)
            .items_center()
            .flex_shrink_0()
            .gap(px(2.0))
            .p(px(2.0))
            .h(gpui_kit::rems(2.0))
            .rounded(px(7.0))
            .bg(palette.elevated);
        for (value, label) in options {
            let chip_id: SharedString = format!("{id}-{value}").into();
            let focus = focus_handle(&mut self.focus, &chip_id, cx);
            let is_selected = value == selected;
            let on_pick = on_pick.clone();
            group = group.child(
                on_activate(
                    div()
                        .id(chip_id.clone())
                        .accessibility_id(chip_id)
                        .role(Role::Button)
                        .aria_label(label.clone())
                        .aria_toggled(if is_selected {
                            Toggled::True
                        } else {
                            Toggled::False
                        })
                        .track_focus(&focus)
                        .tab_index(0)
                        .h_full()
                        .px(px(10.0))
                        .rounded(px(5.0))
                        .flex()
                        .items_center()
                        .cursor_pointer()
                        .css_text(0.8125, 1.25, cx)
                        .when(is_selected, |chip| {
                            chip.bg(palette.background).font_weight(FontWeight::MEDIUM)
                        })
                        .when(!is_selected, |chip| {
                            chip.text_color(palette.muted_foreground)
                        })
                        .child(label),
                    cx,
                    move |this, window, cx| on_pick(this, value.clone(), window, cx),
                )
                .test_support(),
            );
        }
        group.into_any_element()
    }

    /// Inherit (or Default) plus the three effects.
    fn effect_chips(
        &mut self,
        id: &str,
        aria: SharedString,
        value: Option<PermissionEffect>,
        unset: Option<&'static str>,
        cx: &mut Context<Self>,
        on_pick: Pick<Option<PermissionEffect>>,
    ) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let mut options = Vec::new();
        if let Some(unset) = unset {
            options.push(("inherit".to_owned(), strings.get(unset)));
        }
        for effect in EFFECTS {
            options.push((
                effect.as_str().to_owned(),
                strings.get(effect_label(effect)),
            ));
        }
        let selected = value.map_or("inherit", PermissionEffect::as_str);
        self.chips(
            id,
            aria,
            options,
            selected,
            cx,
            Rc::new(move |this, value, window, cx| {
                on_pick(this, PermissionEffect::parse(&value), window, cx)
            }),
        )
    }

    /// The search field above the list, created with the first render.
    fn ensure_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.search.is_some() {
            return;
        }
        let placeholder = locale::strings(cx).get("settings.common.sidebar.searchPlaceholder");
        let input = cx.new(|cx| {
            gpui_kit::component::input::InputState::new(window, cx).placeholder(placeholder)
        });
        let subscription = cx.subscribe_in(
            &input,
            window,
            |this, input, _: &gpui_kit::component::input::InputEvent, _, cx| {
                this.query = input.read(cx).value().to_string();
                cx.notify();
            },
        );
        self.search = Some((input, subscription));
    }

    fn row_menu(
        &self,
        agent: &SettingsAgent,
        cx: &Context<Self>,
    ) -> impl Fn(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu + 'static {
        let strings = locale::strings(cx).clone();
        let weak = cx.weak_entity();
        let name = agent.entry.name.clone();
        let custom = !agent.is_built_in();
        let can_disable = self.can_disable(agent);
        move |mut menu, _, _| {
            let item = |label: SharedString,
                        name: String,
                        weak: WeakEntity<AgentsPage>,
                        action: fn(
                &mut AgentsPage,
                String,
                &mut Window,
                &mut Context<AgentsPage>,
            )| {
                PopupMenuItem::new(label).on_click(move |_, window, cx| {
                    let _ = weak.update(cx, |this, cx| action(this, name.clone(), window, cx));
                })
            };
            if custom {
                menu = menu.item(item(
                    strings.get("settings.common.actions.rename"),
                    name.clone(),
                    weak.clone(),
                    |this, name, window, cx| this.open_rename(name, window, cx),
                ));
            }
            menu = menu.item(item(
                strings.get("settings.common.actions.duplicate"),
                name.clone(),
                weak.clone(),
                |this, name, window, cx| this.duplicate(name, window, cx),
            ));
            if can_disable {
                menu = menu.item(item(
                    strings.get("settings.agents.sidebar.actions.disable"),
                    name.clone(),
                    weak.clone(),
                    |this, name, window, cx| this.set_disabled(name, true, window, cx),
                ));
            }
            if custom {
                menu = menu.item(item(
                    strings.get("settings.common.actions.delete"),
                    name.clone(),
                    weak.clone(),
                    |this, name, window, cx| this.ask_delete(name, window, cx),
                ));
            }
            menu
        }
    }

    fn row(&mut self, agent: &SettingsAgent, cx: &mut Context<Self>) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let name = agent.entry.name.clone();
        let selected = self.selected.as_deref() == Some(name.as_str());
        let id: SharedString = format!("agents-row-{name}").into();
        let focus = focus_handle(&mut self.focus, &id, cx);
        let badge: Option<SharedString> = if agent.is_built_in() {
            Some(strings.get("settings.agents.sidebar.badge.system"))
        } else {
            agent.scope.map(|scope| scope.as_str().into())
        };
        let more = Button::new(SharedString::from(format!("agents-more-{name}")))
            .ghost()
            .with_size(Size::XSmall)
            .accessibility_label(strings.get("chat.messageBody.actions.moreActions"))
            .child(glyph("more", 14.0, palette.muted_foreground))
            .dropdown_menu(self.row_menu(agent, cx));
        let select = name.clone();
        div()
            .id(SharedString::from(format!("agents-item-{name}")))
            .flex_row_from(direction)
            .items_center()
            .rounded(px(6.0))
            .px(px(6.0))
            .py(px(4.0))
            .when(selected, |row| row.bg(palette.selection))
            .child(
                on_activate(
                    div()
                        .id(id.clone())
                        .accessibility_id(id)
                        .role(Role::Button)
                        .aria_label(SharedString::from(name.clone()))
                        .aria_selected(selected)
                        .track_focus(&focus)
                        .tab_index(0)
                        .flex_1()
                        .min_w_0()
                        .cursor_pointer()
                        .child(
                            div()
                                .flex_row_from(direction)
                                .items_center()
                                .gap(px(6.0))
                                .child(div().truncate().child(name.clone()))
                                .children(
                                    mode_icon(agent.entry.mode)
                                        .map(|icon| glyph(icon, 12.0, palette.primary)),
                                )
                                .children(badge.map(|badge| {
                                    div()
                                        .flex_shrink_0()
                                        .px(px(4.0))
                                        .rounded(px(4.0))
                                        .border_1()
                                        .border_color(palette.border)
                                        .bg(palette.elevated)
                                        .css_text(0.6875, 1.0, cx)
                                        .text_color(palette.muted_foreground)
                                        .child(badge)
                                })),
                        )
                        .children(agent.entry.description.clone().map(|description| {
                            div()
                                .truncate()
                                .css_text(0.6875, 1.0, cx)
                                .text_color(palette.muted_foreground)
                                .child(description)
                        })),
                    cx,
                    move |this, window, cx| this.select(&select, window, cx),
                )
                .test_support(),
            )
            .child(more)
            .context_menu(self.row_menu(agent, cx))
            .into_any_element()
    }

    fn sidebar(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        self.ensure_search(window, cx);
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let manageable: Vec<SettingsAgent> = self.manageable().into_iter().cloned().collect();
        let count = manageable.len().to_string();
        let create = self.icon_button(
            "agents-create".into(),
            "add",
            strings.get("settings.agents.page.title.new"),
            cx,
            |this, window, cx| this.create_new(window, cx),
        );
        let query = self.query.clone();
        let matches = |name: &str, description: Option<&str>| {
            matches_rank_query([Some(name), description], &query)
        };
        let shown: Vec<SettingsAgent> = manageable
            .iter()
            .filter(|agent| matches(&agent.entry.name, agent.entry.description.as_deref()))
            .cloned()
            .collect();
        let heading = |key: &'static str, cx: &App| {
            div()
                .px(px(6.0))
                .pt(px(8.0))
                .pb(px(4.0))
                .css_text(0.6875, 1.0, cx)
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(palette.muted_foreground)
                .child(strings.get(key).to_uppercase())
        };
        let mut list = div()
            .id("agents-list")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.list_scroll)
            .px(px(12.0))
            .py(px(8.0))
            .flex()
            .flex_col()
            .gap(px(2.0));
        match &self.list {
            Load::Failed => {
                list = list.child(load_failed(
                    "agents-load-failed",
                    strings.get("settings.openchamber.desktopNetwork.error.loadFailed"),
                    strings.get("desktopHostSwitcher.actions.retry"),
                    cx,
                    |this, cx| this.refresh(cx),
                ));
            }
            Load::Loading => {}
            Load::Ready(_) if manageable.is_empty() => {
                list = list.child(
                    div()
                        .id("agents-empty")
                        .py(px(48.0))
                        .px(px(16.0))
                        .flex()
                        .flex_col()
                        .items_center()
                        .text_center()
                        .text_color(palette.muted_foreground)
                        .child(glyph("robot-2", 40.0, palette.muted_foreground))
                        .child(
                            div()
                                .mt(px(12.0))
                                .font_weight(FontWeight::MEDIUM)
                                .child(strings.get("settings.agents.sidebar.empty.title")),
                        )
                        .child(
                            div()
                                .mt(px(4.0))
                                .css_text(0.8125, 1.25, cx)
                                .child(strings.get("settings.agents.sidebar.empty.description")),
                        ),
                );
            }
            Load::Ready(_) if shown.is_empty() => {
                list = list.child(
                    div()
                        .id("agents-no-matches")
                        .px(px(8.0))
                        .py(px(24.0))
                        .text_center()
                        .css_text(0.8125, 1.25, cx)
                        .text_color(palette.muted_foreground)
                        .child(strings.format(
                            "settings.common.sidebar.noMatches",
                            &[("query", query.trim())],
                        )),
                );
            }
            Load::Ready(_) => {
                let built_in: Vec<&SettingsAgent> =
                    shown.iter().filter(|agent| agent.is_built_in()).collect();
                let custom: Vec<&SettingsAgent> =
                    shown.iter().filter(|agent| !agent.is_built_in()).collect();
                if !built_in.is_empty() {
                    list = list.child(heading("settings.agents.sidebar.section.builtIn", cx));
                    for agent in built_in {
                        list = list.child(self.row(agent, cx));
                    }
                }
                if !custom.is_empty() {
                    list = list.child(heading("settings.agents.sidebar.section.custom", cx));
                    let mut groups: Vec<String> = custom
                        .iter()
                        .filter_map(|agent| agent.group.clone())
                        .collect();
                    groups.sort();
                    groups.dedup();
                    for group in groups {
                        let members: Vec<&SettingsAgent> = custom
                            .iter()
                            .copied()
                            .filter(|agent| agent.group.as_ref() == Some(&group))
                            .collect();
                        let expanded = !self.collapsed.contains(&group);
                        let id: SharedString = format!("agents-group-{group}").into();
                        let focus = focus_handle(&mut self.focus, &id, cx);
                        let toggled = group.clone();
                        let header = on_activate(
                            div()
                                .id(id.clone())
                                .accessibility_id(id)
                                .role(Role::Button)
                                .aria_label(SharedString::from(group.clone()))
                                .aria_expanded(expanded)
                                .track_focus(&focus)
                                .tab_index(0)
                                .flex_row_from(direction)
                                .items_center()
                                .gap(px(4.0))
                                .px(px(8.0))
                                .py(px(4.0))
                                .rounded(px(6.0))
                                .cursor_pointer()
                                .css_text(0.75, 1.0, cx)
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(palette.muted_foreground)
                                .hover(move |style| style.bg(palette.hover))
                                .child(glyph(
                                    if expanded {
                                        "arrow-down-s"
                                    } else if direction == Direction::RightToLeft {
                                        "arrow-left-s"
                                    } else {
                                        "arrow-right-s"
                                    },
                                    14.0,
                                    palette.muted_foreground,
                                ))
                                .child(div().flex_1().truncate().child(group.to_uppercase()))
                                .child(div().opacity(0.6).child(members.len().to_string())),
                            cx,
                            move |this, _, cx| {
                                if !this.collapsed.remove(&toggled) {
                                    this.collapsed.insert(toggled.clone());
                                }
                                cx.notify();
                            },
                        )
                        .test_support();
                        let mut column = div().child(header);
                        if expanded {
                            let mut nested = div()
                                .mt(px(2.0))
                                .flex()
                                .flex_col()
                                .gap(px(2.0))
                                .margin_start(direction, px(8.0))
                                .padding_start(direction, px(12.0))
                                .border_color(palette.border)
                                .when(direction == Direction::LeftToRight, |side| {
                                    side.border_l_2()
                                })
                                .when(direction == Direction::RightToLeft, |side| {
                                    side.border_r_2()
                                });
                            for agent in members {
                                nested = nested.child(self.row(agent, cx));
                            }
                            column = column.child(nested);
                        }
                        list = list.child(column);
                    }
                    for agent in custom.iter().copied().filter(|agent| agent.group.is_none()) {
                        list = list.child(self.row(agent, cx));
                    }
                }
            }
        }
        let disabled: Vec<_> = self
            .disabled
            .iter()
            .filter(|agent| matches(&agent.name, agent.description.as_deref()))
            .cloned()
            .collect();
        if self.list.ready().is_some() && !disabled.is_empty() {
            list = list.child(heading("settings.agents.sidebar.section.disabled", cx));
            for agent in disabled {
                let id: &'static str =
                    Box::leak(format!("agents-enable-{}", agent.name).into_boxed_str());
                let name = agent.name.clone();
                let enable = on_activate(
                    gpui_kit::base::Button::new(id)
                        .accessibility_id(id)
                        .accessibility_label(strings.format(
                            "settings.agents.sidebar.actions.enableAria",
                            &[("name", &agent.name)],
                        ))
                        .disabled(self.toggling.as_deref() == Some(agent.name.as_str()))
                        .h(gpui_kit::rems(1.5))
                        .px(px(8.0))
                        .rounded(px(6.0))
                        .css_text(0.75, 1.0, cx)
                        .child(strings.get("settings.agents.sidebar.actions.enable")),
                    cx,
                    move |this, window, cx| this.set_disabled(name.clone(), false, window, cx),
                );
                list = list.child(
                    div()
                        .flex_row_from(direction)
                        .items_center()
                        .gap(px(8.0))
                        .px(px(6.0))
                        .py(px(4.0))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_color(palette.muted_foreground)
                                .child(div().truncate().child(agent.name.clone()))
                                .children(agent.description.clone().map(|description| {
                                    div()
                                        .truncate()
                                        .css_text(0.6875, 1.0, cx)
                                        .child(description)
                                })),
                        )
                        .child(enable),
                );
            }
        }
        let search = self
            .search
            .as_ref()
            .filter(|_| !manageable.is_empty())
            .map(|(input, _)| {
                div().mt(px(8.0)).child(
                    Input::new(input)
                        .id("agents-search")
                        .accessibility_id("agents-search")
                        .aria_label(strings.get("settings.common.sidebar.searchPlaceholder"))
                        .with_size(Size::Small),
                )
            });
        div()
            .id("agents-sidebar")
            .w(px(256.0))
            .flex_shrink_0()
            .h_full()
            .flex()
            .flex_col()
            .border_color(palette.border)
            .when(direction == Direction::LeftToRight, |side| {
                side.border_r_1()
            })
            .when(direction == Direction::RightToLeft, |side| {
                side.border_l_1()
            })
            .child(
                div()
                    .px(px(12.0))
                    .pt(px(16.0))
                    .pb(px(12.0))
                    .border_b_1()
                    .border_color(palette.border)
                    .child(
                        div()
                            .id("agents-sidebar-title")
                            .role(Role::Heading)
                            .font_weight(FontWeight::SEMIBOLD)
                            .mb(px(12.0))
                            .child(strings.get("settings.agents.sidebar.title")),
                    )
                    .child(
                        div()
                            .flex_row_from(direction)
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .css_text(0.8125, 1.25, cx)
                                    .text_color(palette.muted_foreground)
                                    .child(strings.format(
                                        "settings.agents.sidebar.total",
                                        &[("count", &count)],
                                    )),
                            )
                            .child(create),
                    )
                    .children(search),
            )
            .child(list)
            .into_any_element()
    }

    /// Gives a picker its options and selection when either changed.
    fn sync_picker(
        &mut self,
        key: &'static str,
        picker: &Picker,
        options: Vec<Choice>,
        selected: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = &mut self.editor else {
            return;
        };
        let applied = (
            options.iter().map(|choice| choice.value.clone()).collect(),
            selected.clone(),
        );
        if editor.picker_applied.get(key) == Some(&applied) {
            return;
        }
        editor.picker_applied.insert(key, applied);
        picker.update(cx, |picker, cx| {
            picker.set_items(SearchableVec::new(options), window, cx);
            picker.set_selected_value(&selected, window, cx);
        });
    }

    fn picker(
        id: &'static str,
        state: &Picker,
        label: SharedString,
        width: f32,
        search: Option<SharedString>,
    ) -> AnyElement {
        div()
            .w(px(width))
            .key_context("SettingsPicker")
            .child(
                Select::new(state)
                    .id(id)
                    .accessibility_label(label)
                    .when_some(search, |select, search| select.search_placeholder(search))
                    .w_full(),
            )
            .into_any_element()
    }

    fn number_row(&mut self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let (item, label, tooltip, range, clear) = [
            (
                "agents.temperature",
                "settings.agents.page.field.temperature",
                "settings.agents.page.field.temperatureTooltip",
                Some("settings.agents.page.field.temperatureRange"),
                "settings.agents.page.field.clearTemperatureAria",
            ),
            (
                "agents.top-p",
                "settings.agents.page.field.topP",
                "settings.agents.page.field.topPTooltip",
                Some("settings.agents.page.field.topPRange"),
                "settings.agents.page.field.clearTopPAria",
            ),
            (
                "agents.steps",
                "settings.agents.page.field.steps",
                "settings.agents.page.field.stepsTooltip",
                None,
                "settings.agents.page.field.clearStepsAria",
            ),
        ][index];
        let editor = self.editor.as_ref().expect("an editor draws its fields");
        let input = editor.numbers[index].input.clone();
        let has_value = editor.numbers[index].value.is_some();
        let info: SharedString = match range {
            Some(range) => format!("{} {}", strings.get(tooltip), strings.get(range)).into(),
            None => strings.get(tooltip),
        };
        let id = ["agents-temperature", "agents-top-p", "agents-steps"][index];
        let clear_button = has_value.then(|| {
            self.icon_button(
                format!("{id}-clear").into(),
                "close",
                strings.get(clear),
                cx,
                move |this, window, cx| this.clear_number(index, window, cx),
            )
        });
        field_row(
            item,
            strings.get(label),
            Some(info),
            div()
                .flex_row_from(strings.direction())
                .items_center()
                .gap(px(4.0))
                .child(
                    div()
                        .w(px(128.0))
                        .child(NumberInput::new(&input).with_size(Size::Small)),
                )
                .children(clear_button)
                .into_any_element(),
            None,
            cx,
        )
    }

    fn color_field(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let editor = self.editor.as_ref().expect("an editor draws its fields");
        let selected = editor.color.to_lowercase();
        let hex = editor.hex.clone();
        let preset = COLOR_PRESETS.contains(&selected.as_str());
        let custom = (!selected.is_empty() && !preset) || editor.custom_color;
        let swatch = |this: &mut Self,
                      id: SharedString,
                      label: SharedString,
                      on: bool,
                      fill: Option<u32>,
                      icon: Option<&'static str>,
                      dashed: bool,
                      cx: &mut Context<Self>,
                      action: SwatchAction| {
            let focus = focus_handle(&mut this.focus, &id, cx);
            on_activate(
                div()
                    .id(id.clone())
                    .accessibility_id(id)
                    .role(Role::Button)
                    .aria_label(label)
                    .aria_toggled(if on { Toggled::True } else { Toggled::False })
                    .track_focus(&focus)
                    .tab_index(0)
                    .size(px(24.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_full()
                    .cursor_pointer()
                    .when_some(fill, |swatch, fill| swatch.bg(rgb(fill)))
                    .when(fill.is_none(), |swatch| {
                        swatch.border_1().border_color(palette.border)
                    })
                    .when(dashed && !on, |swatch| swatch.border_dashed())
                    .when(on, |swatch| {
                        swatch.border_2().border_color(palette.foreground)
                    })
                    .children(icon.map(|icon| glyph(icon, 14.0, palette.muted_foreground))),
                cx,
                move |this, window, cx| action(this, window, cx),
            )
            .test_support()
            .into_any_element()
        };
        let mut row = div()
            .id("agents-color")
            .flex_row_from(direction)
            .flex_wrap()
            .items_center()
            .gap(px(10.0));
        row = row.child(swatch(
            self,
            "agents-color-automatic".into(),
            strings.get("settings.agents.page.field.colorAutomatic"),
            selected.is_empty() && !editor_custom(self),
            None,
            Some("close"),
            false,
            cx,
            Box::new(|this, window, cx| this.set_color(String::new(), window, cx)),
        ));
        for color in COLOR_PRESETS {
            row = row.child(swatch(
                self,
                format!("agents-color-{}", color.trim_start_matches('#')).into(),
                strings.format(
                    "settings.agents.page.field.colorSwatchAria",
                    &[("color", color)],
                ),
                selected == color,
                Some(hex_rgb(color)),
                None,
                false,
                cx,
                Box::new(move |this, window, cx| this.set_color(color.to_owned(), window, cx)),
            ));
        }
        let custom_fill =
            (custom && is_hex_color(&selected) && !preset).then(|| hex_rgb(&selected));
        row = row.child(swatch(
            self,
            "agents-color-custom".into(),
            strings.get("settings.agents.page.field.colorCustomAria"),
            custom,
            custom_fill,
            custom_fill.is_none().then_some("add"),
            true,
            cx,
            Box::new(|this, window, cx| this.open_custom_color(window, cx)),
        ));
        if custom {
            let invalid = {
                let draft = hex.read(cx).value().trim().to_owned();
                !draft.is_empty() && !is_hex_color(&draft)
            };
            row = row.child(
                div()
                    .w(px(96.0))
                    .font_family(Theme::global(cx).mono_font_family.clone())
                    .when(invalid, |field| field.text_color(palette.status_error))
                    .child(
                        Input::new(&hex)
                            .id("agents-color-hex")
                            .accessibility_id("agents-color-hex")
                            .aria_label(strings.get("settings.agents.page.field.colorHexAria"))
                            .with_size(Size::Small),
                    ),
            );
        }
        row.into_any_element()
    }

    fn permissions_view(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let directory = self.directory.clone();
        let editor = self.editor.as_ref()?;
        let permissions = editor.permissions.as_ref()?;
        let title = "settings.agents.page.section.toolPermissions";
        match permissions.load {
            Load::Loading => {
                return Some(section_with_info(
                    title,
                    None,
                    false,
                    vec![helper(strings.get("common.loading"), cx)],
                    None,
                    cx,
                ));
            }
            Load::Failed => {
                let failed = load_failed(
                    "agents-permissions-failed",
                    strings.get("settings.agents.page.permissionsEditor.state.loadFailed"),
                    strings.get("settings.agents.page.permissionsEditor.actions.retry"),
                    cx,
                    |this, cx| {
                        this.retry_permissions = true;
                        cx.notify();
                    },
                );
                return Some(section_with_info(
                    title,
                    None,
                    false,
                    vec![failed],
                    None,
                    cx,
                ));
            }
            Load::Ready(()) => {}
        }
        let model = permissions.model.clone();
        let global = permissions.global.clone();
        let expanded = permissions.expanded.clone();
        let patterns = permissions.patterns.clone();
        let custom = permissions.custom.clone();
        let mcp: Vec<String> = permissions.mcp.clone();
        let mcp_keys: Vec<String> = mcp.iter().map(|server| format!("{server}_*")).collect();
        let statuses = self
            .owner
            .upgrade()
            .zip(directory.as_deref())
            .map(|(owner, directory)| owner.read(cx).mcp_status.store.servers(directory).to_vec())
            .unwrap_or_default();
        let effective = |key: &str| effective_effect(key, &global, model.global);
        let effective_hint = |key: &str| {
            strings.format(
                "settings.agents.page.permissionsEditor.effectiveHint",
                &[("action", &strings.get(effect_label(effective(key))))],
            )
        };
        let muted = |text: SharedString, cx: &App| {
            div()
                .css_text(0.6875, 1.0, cx)
                .text_color(palette.muted_foreground)
                .child(text)
                .into_any_element()
        };
        let tag = |text: SharedString, cx: &App| {
            div()
                .px(px(4.0))
                .rounded(px(4.0))
                .bg(palette.elevated)
                .css_text(0.6875, 1.0, cx)
                .text_color(palette.muted_foreground)
                .child(text)
                .into_any_element()
        };
        let mut rows: Vec<AnyElement> = Vec::new();
        // The agent's own fallback for every tool (its `*` rule).
        let default_chips = self.effect_chips(
            "agents-permission-default",
            strings.get("settings.agents.page.permissionsEditor.defaultAria"),
            model.global,
            Some("settings.agents.page.permissionsEditor.action.default"),
            cx,
            Rc::new(|this, effect, window, cx| this.set_global(effect, window, cx)),
        );
        rows.push(
            div()
                .flex_row_from(direction)
                .flex_wrap()
                .items_center()
                .justify_between()
                .gap(px(8.0))
                .pb(px(8.0))
                .child(
                    div()
                        .flex_row_from(direction)
                        .items_center()
                        .gap(px(6.0))
                        .child(strings.get("settings.agents.page.permissionsEditor.defaultLabel"))
                        .child(info_hint(
                            "agents.permissions-default",
                            strings.get("settings.agents.page.permissionsEditor.defaultInfo"),
                            cx,
                        ))
                        .when(model.global.is_none(), |label| {
                            label.child(muted(effective_hint("*"), cx))
                        }),
                )
                .child(default_chips)
                .into_any_element(),
        );
        let row = |this: &mut Self,
                   key: &str,
                   label: String,
                   status: Option<SharedString>,
                   cx: &mut Context<Self>|
         -> AnyElement {
            let state = model.key(key).cloned();
            let supports = supports_patterns(key, state.as_ref());
            let open = expanded.contains(key) && supports;
            let slug = key.replace(['*', ' '], "_");
            let toggle_id: SharedString = format!("agents-permission-{slug}-toggle").into();
            let focus = focus_handle(&mut this.focus, &toggle_id, cx);
            let toggled = key.to_owned();
            let effect = state.as_ref().and_then(|state| state.effect);
            let count = state.as_ref().map_or(0, |state| state.patterns.len());
            let head = on_activate(
                div()
                    .id(toggle_id.clone())
                    .accessibility_id(toggle_id)
                    .role(Role::Button)
                    .aria_label(SharedString::from(label.clone()))
                    .when(supports, |head| {
                        head.aria_expanded(open)
                            .track_focus(&focus)
                            .tab_index(0)
                            .cursor_pointer()
                    })
                    .flex_row_from(direction)
                    .flex_wrap()
                    .items_center()
                    .gap(px(6.0))
                    .min_w_0()
                    .child(div().when(!supports, |icon| icon.opacity(0.0)).child(glyph(
                        if open {
                            "arrow-down-s"
                        } else if direction == Direction::RightToLeft {
                            "arrow-left-s"
                        } else {
                            "arrow-right-s"
                        },
                        14.0,
                        palette.muted_foreground,
                    )))
                    .child(label.clone())
                    .child(
                        div()
                            .font_family(Theme::global(cx).mono_font_family.clone())
                            .css_text(0.6875, 1.0, cx)
                            .text_color(palette.muted_foreground)
                            .child(key.to_owned()),
                    )
                    .children(status.map(|status| tag(status, cx)))
                    .when(effect.is_none(), |head| {
                        head.child(muted(effective_hint(key), cx))
                    })
                    .when(count > 0, |head| {
                        head.child(tag(
                            strings.format(
                                "settings.agents.page.permissionsEditor.ruleCount",
                                &[("count", &count.to_string())],
                            ),
                            cx,
                        ))
                    }),
                cx,
                move |this, window, cx| {
                    if supports {
                        this.toggle_expanded(&toggled, window, cx)
                    }
                },
            )
            .test_support();
            let chip_key = key.to_owned();
            let chips = this.effect_chips(
                &format!("agents-permission-{slug}"),
                strings.format(
                    "settings.agents.page.permissionsEditor.keyAria",
                    &[("key", key)],
                ),
                effect,
                Some("settings.agents.page.permissionsEditor.action.inherit"),
                cx,
                Rc::new(move |this, effect, window, cx| {
                    this.set_key_effect(&chip_key, effect, window, cx)
                }),
            );
            let mut block = div()
                .id(SharedString::from(format!("agents-permission-{slug}")))
                .border_t_1()
                .border_color(palette.border)
                .py(px(8.0))
                .child(
                    div()
                        .flex_row_from(direction)
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .child(head)
                        .child(chips),
                );
            if open {
                let mut nested = div()
                    .mt(px(8.0))
                    .padding_start(direction, px(20.0))
                    .flex()
                    .flex_col()
                    .gap(px(8.0));
                let inputs = patterns.get(key).cloned().unwrap_or_default();
                for (index, entry) in state
                    .iter()
                    .flat_map(|state| state.patterns.iter())
                    .enumerate()
                {
                    let Some(input) = inputs.get(index) else {
                        continue;
                    };
                    let aria = strings.format(
                        "settings.agents.page.permissionsEditor.patternActionAria",
                        &[("key", key)],
                    );
                    let pattern_key = key.to_owned();
                    let pattern_chips = this.effect_chips(
                        &format!("agents-permission-{slug}-pattern-{index}"),
                        aria.clone(),
                        Some(entry.effect),
                        None,
                        cx,
                        Rc::new(move |this, effect, window, cx| {
                            if let Some(effect) = effect {
                                this.set_pattern_effect(&pattern_key, index, effect, window, cx)
                            }
                        }),
                    );
                    let removed = key.to_owned();
                    let remove = this.icon_button(
                        format!("agents-permission-{slug}-pattern-{index}-remove").into(),
                        "close",
                        strings
                            .get("settings.agents.page.permissionsEditor.actions.removeRuleAria"),
                        cx,
                        move |this, window, cx| this.remove_pattern(&removed, index, window, cx),
                    );
                    nested = nested.child(
                        div()
                            .flex_row_from(direction)
                            .flex_wrap()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .w(px(320.0))
                                    .font_family(Theme::global(cx).mono_font_family.clone())
                                    .child(
                                        Input::new(input)
                                            .id(SharedString::from(format!(
                                                "agents-permission-{slug}-pattern-{index}-input"
                                            )))
                                            .aria_label(aria)
                                            .with_size(Size::Small),
                                    ),
                            )
                            .child(pattern_chips)
                            .child(remove),
                    );
                }
                let added = key.to_owned();
                let add_id: &'static str =
                    Box::leak(format!("agents-permission-{slug}-add").into_boxed_str());
                nested = nested.child(div().child(this.button(
                    add_id,
                    strings.get("settings.agents.page.permissionsEditor.actions.addRule"),
                    true,
                    cx,
                    move |this, window, cx| this.add_pattern(&added, window, cx),
                )));
                block = block.child(nested);
            }
            block.into_any_element()
        };
        let mut tools = div();
        for key in tool_keys(&model, &mcp_keys) {
            let label = key_label(&key);
            tools = tools.child(row(self, &key, label, None, cx));
        }
        rows.push(tools.into_any_element());
        if !mcp.is_empty() {
            let mut servers = div().child(
                div()
                    .flex_row_from(direction)
                    .items_center()
                    .gap(px(6.0))
                    .border_t_1()
                    .border_color(palette.border)
                    .pt(px(12.0))
                    .pb(px(4.0))
                    .child(strings.get("settings.agents.page.permissionsEditor.mcpTitle"))
                    .child(info_hint(
                        "agents.permissions-mcp",
                        strings.get("settings.agents.page.permissionsEditor.mcpInfo"),
                        cx,
                    )),
            );
            for server in &mcp {
                let status = statuses
                    .iter()
                    .find(|status| &status.name == server)
                    .and_then(|status| match status.connection {
                        McpConnection::Connected => {
                            Some("settings.mcp.page.status.label.connected")
                        }
                        McpConnection::Failed => Some("settings.mcp.page.status.label.failed"),
                        McpConnection::NeedsAuth => {
                            Some("settings.mcp.page.status.label.needsAuth")
                        }
                        McpConnection::Disabled => {
                            Some("settings.agents.page.permissionsEditor.mcpStatus.disabled")
                        }
                        McpConnection::Pending => {
                            Some("settings.agents.page.permissionsEditor.mcpStatus.pending")
                        }
                        McpConnection::Unrecognized => None,
                    })
                    .map(|key| strings.get(key));
                servers = servers.child(row(
                    self,
                    &format!("{server}_*"),
                    server.clone(),
                    status,
                    cx,
                ));
            }
            rows.push(servers.into_any_element());
        }
        let can_add = !custom.read(cx).value().trim().is_empty();
        let add = self.button(
            "agents-permission-add-key",
            strings.get("settings.agents.page.permissionsEditor.actions.addKey"),
            can_add,
            cx,
            |this, window, cx| this.add_custom_key(window, cx),
        );
        rows.push(
            div()
                .flex_row_from(direction)
                .flex_wrap()
                .items_center()
                .gap(px(8.0))
                .border_t_1()
                .border_color(palette.border)
                .pt(px(12.0))
                .child(
                    div()
                        .w(px(256.0))
                        .font_family(Theme::global(cx).mono_font_family.clone())
                        .child(
                            Input::new(&custom)
                                .id("agents-permission-custom-key")
                                .accessibility_id("agents-permission-custom-key")
                                .aria_label(strings.get(
                                    "settings.agents.page.permissionsEditor.customKeyPlaceholder",
                                ))
                                .with_size(Size::Small),
                        ),
                )
                .child(add)
                .into_any_element(),
        );
        Some(section_with_info(
            title,
            Some(strings.get("settings.agents.page.permissionsEditor.sectionInfo")),
            false,
            rows,
            None,
            cx,
        ))
    }

    fn empty_editor(&self, cx: &App) -> AnyElement {
        let strings = locale::strings(cx);
        let palette = cx.global::<Palette>();
        div()
            .id("agents-empty-editor")
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(px(4.0))
            .text_color(palette.muted_foreground)
            .child(glyph("robot-2", 48.0, palette.muted_foreground))
            .child(strings.get("settings.agents.page.empty.title"))
            .child(
                div()
                    .css_text(0.8125, 1.25, cx)
                    .child(strings.get("settings.agents.page.empty.description")),
            )
            .into_any_element()
    }

    fn editor_view(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(form) = self.form(cx) else {
            return self.empty_editor(cx);
        };
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        let direction = strings.direction();
        let (models, variants) = self.model_choices(&form, cx);
        let editor = self.editor.as_ref().expect("a form has an editor");
        let is_new = editor.draft.is_some();
        let title: SharedString = if is_new {
            strings.get("settings.agents.page.title.new")
        } else {
            editor.name.clone().into()
        };
        let subtitle = strings.get(if is_new {
            "settings.agents.page.subtitle.new"
        } else {
            "settings.agents.page.subtitle.edit"
        });
        let entity = match &editor.entity {
            Load::Ready(_) if editor.saved.is_some() => Load::Ready(()),
            Load::Failed => Load::Failed,
            _ => Load::Loading,
        };
        let stored = editor.stored.clone();
        let creating = editor.creating;
        let name_text = editor.name_input.read(cx).value().to_string();
        let (name_input, description, system, variant_input) = (
            editor.name_input.clone(),
            editor.description.clone(),
            editor.system.clone(),
            editor.variant_input.clone(),
        );
        let (scope_picker, model_picker, variant_picker) = (
            editor.scope_picker.clone(),
            editor.model_picker.clone(),
            editor.variant_picker.clone(),
        );
        let runtime = (!is_new)
            .then(|| self.agent(&editor.name).cloned())
            .flatten();
        let header = div()
            .mb(px(24.0))
            .child(
                div()
                    .id("agents-title")
                    .accessibility_id("agents-title")
                    .role(Role::Heading)
                    .aria_label(title.clone())
                    .css_text(1.125, 1.5, cx)
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            )
            .child(
                div()
                    .mt(px(4.0))
                    .text_color(palette.muted_foreground)
                    .child(subtitle),
            );
        let frame = div()
            .css_text(0.875, 1.25, cx)
            .id("agents-editor")
            .size_full()
            .min_w_0()
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .px(px(48.0))
            .py(px(32.0))
            .when(direction == Direction::RightToLeft, |view| {
                view.text_right()
            })
            .child(header);
        match entity {
            Load::Loading => {
                return frame
                    .child(helper(strings.get("common.loading"), cx))
                    .into_any_element();
            }
            Load::Failed => {
                return frame
                    .child(load_failed(
                        "agents-entity-failed",
                        strings.get("settings.openchamber.desktopNetwork.error.loadFailed"),
                        strings.get("desktopHostSwitcher.actions.retry"),
                        cx,
                        |this, cx| {
                            this.retry_entity = true;
                            cx.notify();
                        },
                    ))
                    .into_any_element();
            }
            Load::Ready(()) => {}
        }
        // Runtime values (built-in defaults, plugin agents) are hints only.
        if let Some(agent) = &runtime {
            let hint = agent
                .entry
                .description
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(SharedString::from)
                .unwrap_or_else(|| {
                    strings.get("settings.agents.page.field.descriptionPlaceholder")
                });
            if description.read(cx).presentation().placeholder() != &hint {
                description.update(cx, |input, cx| input.set_placeholder(hint, window, cx));
            }
            let hint = agent
                .system
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(SharedString::from)
                .unwrap_or_else(|| {
                    strings.get("settings.agents.page.field.systemPromptPlaceholder")
                });
            if system.read(cx).presentation().placeholder() != &hint {
                system.update(cx, |input, cx| input.set_placeholder(hint, window, cx));
            }
        }
        // Pickers follow the catalog and the form.
        self.sync_picker(
            "model",
            &model_picker,
            models,
            form.model.clone(),
            window,
            cx,
        );
        let mut variant_options = variants.clone();
        if !form.variant.is_empty() && !variant_options.contains(&form.variant) {
            variant_options.insert(0, form.variant.clone());
        }
        let use_variant_select = !variants.is_empty();
        if use_variant_select {
            let mut choices = vec![Choice {
                value: "__default".into(),
                label: strings.get("chat.modelControls.default"),
            }];
            choices.extend(variant_options.iter().map(|variant| Choice {
                value: variant.clone(),
                label: variant.clone().into(),
            }));
            let selected = if form.variant.is_empty() {
                "__default".to_owned()
            } else {
                form.variant.clone()
            };
            self.sync_picker("variant", &variant_picker, choices, selected, window, cx);
        }
        let mut notes: Vec<AnyElement> = Vec::new();
        if !is_new && let Some(stored) = &stored {
            if stored.legacy {
                notes.push(
                    div()
                        .id("agents-legacy-note")
                        .mb(px(16.0))
                        .flex_row_from(direction)
                        .items_start()
                        .gap(px(6.0))
                        .child(glyph("information", 14.0, palette.muted_foreground))
                        .child(helper(strings.get("settings.common.legacyFormat.note"), cx))
                        .into_any_element(),
                );
            }
            if stored.source == AgentSource::None {
                notes.push(
                    div()
                        .id("agents-runtime-note")
                        .mb(px(16.0))
                        .flex_row_from(direction)
                        .items_start()
                        .gap(px(6.0))
                        .child(glyph("information", 14.0, palette.muted_foreground))
                        .child(helper(
                            strings.get("settings.agents.page.runtimeProvided.note"),
                            cx,
                        ))
                        .into_any_element(),
                );
            }
        }
        let failed = (self.save_failed && !is_new).then(|| {
            load_failed(
                "agents-save-failed",
                strings.get("settings.common.status.saveFailed"),
                strings.get("desktopHostSwitcher.actions.retry"),
                cx,
                |this, cx| {
                    this.retry_requested = true;
                    cx.notify();
                },
            )
        });
        let stacked = |label: SharedString,
                       info: Option<SharedString>,
                       item: &str,
                       control: AnyElement,
                       cx: &App| {
            div()
                .id(SharedString::from(format!(
                    "{}-row",
                    item.replace('.', "-")
                )))
                .py(px(6.0))
                .child(
                    div()
                        .flex_row_from(direction)
                        .items_center()
                        .gap(px(6.0))
                        .child(label)
                        .children(info.map(|info| info_hint(item, info, cx))),
                )
                .child(div().mt(px(6.0)).child(control))
                .into_any_element()
        };
        let mut identity: Vec<AnyElement> = Vec::new();
        if is_new {
            identity.push(field_row(
                "agents.name",
                strings.get("settings.agents.page.field.agentName"),
                None,
                div()
                    .flex_row_from(direction)
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_row_from(direction)
                            .items_center()
                            .gap(px(4.0))
                            .child(div().text_color(palette.muted_foreground).child("@"))
                            .child(
                                div().w(px(160.0)).child(
                                    Input::new(&name_input)
                                        .id("agents-name")
                                        .accessibility_id("agents-name")
                                        .aria_label(
                                            strings.get("settings.agents.page.field.agentName"),
                                        )
                                        .with_size(Size::Small),
                                ),
                            ),
                    )
                    .child(Self::picker(
                        "agents-scope",
                        &scope_picker,
                        strings.get("snippets.field.scopeAria"),
                        120.0,
                        None,
                    ))
                    .into_any_element(),
                None,
                cx,
            ));
        }
        identity.push(stacked(
            strings.get("settings.common.field.description"),
            None,
            "agents.description",
            Textarea::new(&description)
                .accessibility_id("agents-description")
                .aria_label(strings.get("settings.common.field.description"))
                .into_any_element(),
            cx,
        ));
        let mode_chips = self.chips(
            "agents-mode",
            strings.get("settings.agents.page.field.mode"),
            vec![
                (
                    "primary".into(),
                    strings.get("settings.agents.page.mode.primary"),
                ),
                (
                    "subagent".into(),
                    strings.get("settings.agents.page.mode.subagent"),
                ),
                ("all".into(), strings.get("settings.agents.page.mode.all")),
            ],
            match form.mode {
                AgentMode::Primary => "primary",
                AgentMode::Subagent => "subagent",
                AgentMode::All => "all",
            },
            cx,
            Rc::new(|this, value, window, cx| {
                let mode = match value.as_str() {
                    "primary" => AgentMode::Primary,
                    "all" => AgentMode::All,
                    _ => AgentMode::Subagent,
                };
                this.set_mode(mode, window, cx)
            }),
        );
        identity.push(stacked(
            strings.get("settings.agents.page.field.mode"),
            Some(strings.get("settings.agents.page.field.modeTooltip")),
            "agents.mode",
            div().child(mode_chips).into_any_element(),
            cx,
        ));
        let color = self.color_field(cx);
        identity.push(stacked(
            strings.get("settings.agents.page.field.color"),
            Some(strings.get("settings.agents.page.field.colorTooltip")),
            "agents.color",
            color,
            cx,
        ));
        let mut parameters: Vec<AnyElement> = Vec::new();
        parameters.push(field_row(
            "agents.model",
            strings.get("settings.agents.page.field.overrideModel"),
            None,
            Self::picker(
                "agents-model",
                &model_picker,
                strings.get("settings.agents.page.field.overrideModel"),
                224.0,
                Some(strings.get("settings.agents.modelSelector.searchPlaceholder")),
            ),
            None,
            cx,
        ));
        let variant_info: SharedString = format!(
            "{} {}",
            strings.get("settings.agents.page.field.variantTooltip"),
            strings.get("settings.agents.page.field.variantHint")
        )
        .into();
        let variant_control = if use_variant_select {
            Self::picker(
                "agents-variant-select",
                &variant_picker,
                strings.get("settings.agents.page.field.variant"),
                160.0,
                None,
            )
        } else {
            let disabled = form.model.is_empty() && form.variant.is_empty();
            let clear = (!form.variant.is_empty()).then(|| {
                self.icon_button(
                    "agents-variant-clear".into(),
                    "close",
                    strings.get("settings.common.actions.clear"),
                    cx,
                    |this, window, cx| this.set_variant(String::new(), window, cx),
                )
            });
            div()
                .flex_row_from(direction)
                .items_center()
                .gap(px(4.0))
                .child(
                    div()
                        .w(px(160.0))
                        .when(disabled, |field| field.opacity(0.5))
                        .child(
                            Input::new(&variant_input)
                                .id("agents-variant")
                                .accessibility_id("agents-variant")
                                .disabled(disabled)
                                .aria_label(strings.get("settings.agents.page.field.variant"))
                                .with_size(Size::Small),
                        ),
                )
                .children(clear)
                .into_any_element()
        };
        parameters.push(field_row(
            "agents.variant",
            strings.get("settings.agents.page.field.variant"),
            Some(variant_info),
            variant_control,
            None,
            cx,
        ));
        for index in 0..3 {
            parameters.push(self.number_row(index, cx));
        }
        let mono = Theme::global(cx).mono_font_family.clone();
        let system_section = section_with_info(
            "settings.agents.page.section.systemPrompt",
            None,
            false,
            vec![
                div()
                    .id("agents-system-prompt-row")
                    .css_text(0.8125, 1.25, cx)
                    .font_family(mono)
                    .child(
                        Textarea::new(&system)
                            .accessibility_id("agents-system-prompt")
                            .aria_label(strings.get("settings.agents.page.section.systemPrompt")),
                    )
                    .into_any_element(),
            ],
            None,
            cx,
        );
        let permissions = if is_new {
            None
        } else {
            self.permissions_view(cx)
        };
        let actions = is_new.then(|| {
            let can_create = !creating && !self.writes.closing() && !name_text.trim().is_empty();
            let create = self.button(
                "agents-create-confirm",
                strings.get(if creating {
                    "settings.common.actions.saving"
                } else {
                    "settings.common.actions.create"
                }),
                can_create,
                cx,
                |this, window, cx| this.create(window, cx),
            );
            let cancel = self.button(
                "agents-create-cancel",
                strings.get("settings.common.actions.cancel"),
                !creating,
                cx,
                |this, _, cx| this.cancel_create(cx),
            );
            div()
                .pt(px(24.0))
                .pb(px(32.0))
                .flex_row_from(direction)
                .items_center()
                .gap(px(8.0))
                .child(create)
                .child(cancel)
        });
        frame
            .children(notes)
            .children(failed)
            .child(section_with_info(
                "settings.agents.page.section.identityRole",
                None,
                true,
                identity,
                None,
                cx,
            ))
            .child(section_with_info(
                "settings.agents.page.section.modelParameters",
                None,
                false,
                parameters,
                None,
                cx,
            ))
            .child(system_section)
            .children(permissions)
            .children(actions)
            .into_any_element()
    }
}

fn editor_custom(page: &AgentsPage) -> bool {
    page.editor
        .as_ref()
        .is_some_and(|editor| editor.custom_color)
}

impl Render for AgentsPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let strings = locale::strings(cx).clone();
        let palette = cx.global::<Palette>().clone();
        if std::mem::take(&mut self.retry_requested) {
            self.request_save(window, cx);
        }
        if std::mem::take(&mut self.retry_entity) {
            self.read_entity(window, cx);
        }
        if std::mem::take(&mut self.retry_permissions) {
            self.read_permissions(window, cx);
        }
        if self.target.is_none() {
            return div()
                .id("agents-settings-page")
                .size_full()
                .px(px(48.0))
                .py(px(32.0))
                .child(crate::settings_view::page_header(Page::Agents, cx))
                .child(helper(strings.get("common.unavailable"), cx))
                .into_any_element();
        }
        let sidebar = self.sidebar(window, cx);
        let editor = self.editor_view(window, cx);
        div()
            .id("agents-settings-page")
            .role(Role::Group)
            .aria_label(strings.get(Page::Agents.title()))
            .size_full()
            .flex_row_from(strings.direction())
            .text_color(palette.foreground)
            .child(sidebar)
            .child(div().flex_1().min_w_0().h_full().child(editor))
            .into_any_element()
    }
}
