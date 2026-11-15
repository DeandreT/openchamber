use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use gpui_kit::test::TestWindowExt;
use gpui_kit::{AnyWindowHandle, TestAppContext};
use openchamber_native_core::agent_permission::PermissionEffect;
use serde_json::{Value, json};

use super::*;
use crate::settings_controls::tests::{ResponseGate, retarget};
use crate::settings_navigation::Page;
use crate::settings_test_server::{Request, Server, open, settings, settle};

/// An agent store: OpenCode's list, each agent's lookup, stored entry and
/// rules, the disabled list, create, update and delete. The switches answer
/// 500 while set.
struct Fixture {
    server: Server,
    store: Arc<Mutex<Vec<Value>>>,
    fail_list: Arc<AtomicBool>,
    fail_writes: Arc<AtomicBool>,
    fail_rules: Arc<AtomicBool>,
}

fn agent(name: &str, mode: &str, built_in: bool, config: Value) -> Value {
    let scope = if built_in { Value::Null } else { json!("user") };
    json!({"name": name, "mode": mode, "builtIn": built_in, "scope": scope,
           "config": config, "rules": [], "disabled": false})
}

fn fixture() -> Fixture {
    gated_fixture(None)
}

/// `hold` names a method whose first request waits on the gate.
fn gated_fixture(hold: Option<(&'static str, Arc<ResponseGate>)>) -> Fixture {
    let held_once = AtomicBool::new(false);
    let mut reviewer = agent(
        "reviewer",
        "subagent",
        false,
        json!({"description": "Reviews", "mode": "subagent", "model": "anthropic/claude#high",
               "steps": 12, "system": "Be careful",
               "request": {"headers": {"x-team": "a"}, "body": {"temperature": 0.3, "seed": 7}}}),
    );
    reviewer["rules"] = json!([
        {"action": "shell", "resource": "git push *", "effect": "allow"},
        {"action": "*", "resource": "*", "effect": "ask"},
    ]);
    reviewer["group"] = json!("team");
    let store = Arc::new(Mutex::new(vec![
        agent("build", "primary", true, json!({})),
        agent("plan", "primary", true, json!({})),
        reviewer,
        agent(
            "docs",
            "subagent",
            false,
            json!({"description": "Writes docs", "mode": "subagent"}),
        ),
    ]));
    let fail_list = Arc::new(AtomicBool::new(false));
    let fail_writes = Arc::new(AtomicBool::new(false));
    let fail_rules = Arc::new(AtomicBool::new(false));
    let (held, list_fails, write_fails, rule_fails) = (
        Arc::clone(&store),
        Arc::clone(&fail_list),
        Arc::clone(&fail_writes),
        Arc::clone(&fail_rules),
    );
    let server = Server::new(move |request| {
        if let Some((method, gate)) = &hold
            && request.method == *method
            && !held_once.swap(true, Ordering::AcqRel)
        {
            gate.hold();
        }
        let path = request.target.split('?').next().unwrap_or_default();
        let mut store = held.lock().expect("store");
        if request.is("GET", "/api/agent") {
            if list_fails.load(Ordering::Acquire) {
                return (500, json!({"error": "fixture read failure"}));
            }
            let listed: Vec<Value> = store
                .iter()
                .filter(|agent| agent["disabled"] != true)
                .map(|agent| {
                    json!({"id": agent["name"], "mode": agent["mode"],
                           "description": agent["config"]["description"]})
                })
                .collect();
            return (200, json!({"location": {}, "data": listed}));
        }
        if request.is("GET", "/api/config/disabled-agents") {
            let disabled: Vec<Value> = store
                .iter()
                .filter(|agent| agent["disabled"] == true)
                .map(|agent| json!({"name": agent["name"], "scope": "user", "path": null}))
                .collect();
            return (200, json!({"agents": disabled}));
        }
        if request.is("GET", "/api/config/mcp") {
            return (200, json!([{"name": "github"}]));
        }
        let Some(rest) = path.strip_prefix("/api/config/agents/") else {
            return (404, json!({"error": "not in this fixture"}));
        };
        let (name, resource) = rest.split_once('/').unwrap_or((rest, ""));
        let name = name.to_owned();
        if request.method == "GET" {
            let Some(entry) = store.iter().find(|agent| agent["name"] == name.as_str()) else {
                return (404, json!({"error": "not found"}));
            };
            let built_in = entry["builtIn"] == true;
            let group = entry["group"]
                .as_str()
                .map(|group| format!("{group}/"))
                .unwrap_or_default();
            let file = format!("/config/agents/{group}{name}.md");
            return match resource {
                "" => (
                    200,
                    json!({"name": name, "scope": entry["scope"], "isBuiltIn": built_in,
                           "sources": {"md": {"exists": !built_in, "scope": entry["scope"], "path": file},
                                       "json": {"exists": false}}}),
                ),
                "config" => {
                    let mut config = entry["config"].clone();
                    config["permissions"] = entry["rules"].clone();
                    let source = if built_in { "none" } else { "md" };
                    let path = if built_in { Value::Null } else { json!(file) };
                    (
                        200,
                        json!({"source": source, "scope": entry["scope"], "path": path,
                               "legacy": false, "config": config}),
                    )
                }
                "permissions" if rule_fails.load(Ordering::Acquire) => {
                    (500, json!({"error": "fixture rules failure"}))
                }
                "permissions" => (
                    200,
                    json!({"global": [{"action": "shell", "resource": "*", "effect": "deny"}],
                           "agent": entry["rules"], "effective": [], "source": "md", "path": null}),
                ),
                _ => (404, json!({"error": "not in this fixture"})),
            };
        }
        if write_fails.load(Ordering::Acquire) {
            return (500, json!({"error": "fixture write failure"}));
        }
        match request.method.as_str() {
            "POST" => {
                let mut config = request.body.clone();
                let scope = config
                    .as_object_mut()
                    .and_then(|config| config.remove("scope"));
                let rules = config
                    .as_object_mut()
                    .and_then(|config| config.remove("permissions"))
                    .unwrap_or(json!([]));
                let mode = config["mode"].clone();
                store.push(
                    json!({"name": name, "mode": mode, "builtIn": false, "scope": scope,
                                  "config": config, "rules": rules, "disabled": false}),
                );
            }
            "PATCH" => {
                let Some(entry) = store
                    .iter_mut()
                    .find(|agent| agent["name"] == name.as_str())
                else {
                    return (404, json!({"error": "not found"}));
                };
                for (key, value) in request.body.as_object().into_iter().flatten() {
                    match key.as_str() {
                        "permissions" => entry["rules"] = value.clone(),
                        "disabled" => entry["disabled"] = json!(value == &json!(true)),
                        _ if value.is_null() => {
                            if let Some(config) = entry["config"].as_object_mut() {
                                config.remove(key);
                            }
                        }
                        _ => entry["config"][key.as_str()] = value.clone(),
                    }
                }
            }
            "DELETE" => {
                if store
                    .iter()
                    .any(|agent| agent["name"] == name.as_str() && agent["builtIn"] == true)
                {
                    return (500, json!({"error": "Agent is built-in"}));
                }
                store.retain(|agent| agent["name"] != name.as_str());
            }
            _ => return (404, json!({"error": "not in this fixture"})),
        }
        (200, json!({"success": true}))
    });
    Fixture {
        server,
        store,
        fail_list,
        fail_writes,
        fail_rules,
    }
}

fn page(workspace: &Entity<Workspace>, cx: &TestAppContext) -> Entity<AgentsPage> {
    let settings = settings(workspace, cx);
    cx.read(|cx| settings.read(cx).agents.clone())
}

fn act(
    window: AnyWindowHandle,
    page: &Entity<AgentsPage>,
    cx: &mut TestAppContext,
    action: impl FnOnce(&mut AgentsPage, &mut Window, &mut Context<AgentsPage>),
) {
    cx.update_window(window, |_, window, cx| {
        page.update(cx, |page, cx| action(page, window, cx));
    })
    .expect("test window");
    settle(window, cx);
}

fn set_system(
    page: &mut AgentsPage,
    text: &str,
    window: &mut Window,
    cx: &mut Context<AgentsPage>,
) {
    let system = page.editor.as_ref().expect("editor").system.clone();
    let text = text.to_owned();
    system.update(cx, |input, cx| input.set_value(text, window, cx));
}

fn stored(fixture: &Fixture, name: &str) -> Value {
    fixture
        .store
        .lock()
        .expect("store")
        .iter()
        .find(|agent| agent["name"] == name)
        .cloned()
        .unwrap_or(Value::Null)
}

fn writes(fixture: &Fixture) -> Vec<Request> {
    fixture.server.writes()
}

fn open_reviewer(
    fixture: &Fixture,
    cx: &mut TestAppContext,
) -> (AnyWindowHandle, Entity<Workspace>, Entity<AgentsPage>) {
    let (window, workspace) = open(&fixture.server, Page::Agents, cx);
    let page = page(&workspace, cx);
    act(window, &page, cx, |page, window, cx| {
        page.select("reviewer", window, cx)
    });
    (window, workspace, page)
}

#[test]
fn agents_settings_a_write_carries_unowned_request_keys_and_changed_colour_only() {
    let entity = AgentEntity {
        request: Some(
            json!({"headers": {"x": "y"}, "settings": {}, "body": {"temperature": 0.3, "seed": 7}}),
        ),
        ..AgentEntity::default()
    };
    let form = Form {
        description: "  ".into(),
        model: "openai/gpt".into(),
        variant: " high ".into(),
        system: "  ".into(),
        top_p: Some(0.5),
        ..Form::default()
    };
    let changes = form.changes(&entity, "", None);
    assert_eq!(changes.description, None, "an empty description is left");
    assert_eq!(changes.model, Some(Some("openai/gpt#high".into())));
    assert_eq!(changes.system, Some(None), "an emptied prompt is removed");
    assert_eq!(changes.color, None, "an unchanged colour is not written");
    assert_eq!(
        changes.request,
        Some(Some(
            json!({"headers": {"x": "y"}, "body": {"seed": 7, "top_p": 0.5}})
        )),
        "headers and unowned body keys are carried; temperature is removed"
    );
    let changes = Form {
        color: "#e5484d".into(),
        ..Form::default()
    }
    .changes(&AgentEntity::default(), "#30a46c", Some(&Draft::default()));
    assert_eq!(changes.color, Some(Some("#e5484d".into())));
    assert_eq!(changes.system, None, "a draft leaves an empty prompt out");
    assert_eq!(changes.request, Some(None));
    assert_eq!(
        stored_color(Some("#AAAAAA")),
        "",
        "the migrated placeholder is automatic"
    );
    assert_eq!(stored_color(Some(" #3E63DD ")), "#3e63dd");
    assert_eq!(agent_name("  my  new agent "), "my-new-agent");
    assert_eq!(
        unique_name("new-agent", |name| name == "new-agent"),
        "new-agent-1"
    );
    assert_eq!(copy_name("x", |name| name == "x-copy"), "x-copy-2");
    assert_eq!(
        TEMPERATURE.parse("3"),
        Some(Some(2.0)),
        "clamped to the range"
    );
    assert_eq!(TEMPERATURE.parse("0.75"), Some(Some(0.8)));
    assert_eq!(TEMPERATURE.parse("abc"), Some(None));
    assert_eq!(TEMPERATURE.parse(" "), None);
    assert_eq!(number_text(Some(1.0)), "1");
}

#[gpui_kit::test]
fn agents_settings_the_list_groups_agents_and_a_selected_agent_opens_its_stored_form(
    cx: &mut TestAppContext,
) {
    let fixture = fixture();
    let (window, _, page) = open_reviewer(&fixture, cx);
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        for row in [
            "agents-row-build",
            "agents-row-plan",
            "agents-row-reviewer",
            "agents-row-docs",
            "agents-group-team",
        ] {
            assert!(window.try_find(row).is_some(), "{row} is listed");
        }
        assert!(window.try_find("agents-load-failed").is_none());
        assert!(
            window
                .try_find("agents-permission-github__-toggle")
                .is_some(),
            "an MCP server has its row"
        );
    })
    .expect("test window");
    cx.read(|cx| {
        let page = page.read(cx);
        let form = page.form(cx).expect("form");
        assert_eq!(form.system, "Be careful");
        assert_eq!(form.model, "anthropic/claude");
        assert_eq!(form.variant, "high");
        assert_eq!(form.steps, Some(12.0));
        assert_eq!(form.temperature, Some(0.3));
        let permissions = page
            .editor
            .as_ref()
            .and_then(|editor| editor.permissions.as_ref())
            .expect("rules");
        assert_eq!(permissions.model.global, Some(PermissionEffect::Ask));
        assert_eq!(permissions.mcp, ["github"]);
    });
    assert!(
        writes(&fixture).is_empty(),
        "opening an agent writes nothing"
    );
}

#[gpui_kit::test]
fn agents_settings_a_failed_list_read_offers_retry_and_never_an_empty_list(
    cx: &mut TestAppContext,
) {
    let fixture = fixture();
    fixture.fail_list.store(true, Ordering::Release);
    let (window, workspace) = open(&fixture.server, Page::Agents, cx);
    let page = page(&workspace, cx);
    cx.read(|cx| assert_eq!(page.read(cx).list, Load::Failed));
    act(window, &page, cx, |page, window, cx| {
        page.create_new(window, cx)
    });
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("agents-load-failed-retry").is_some());
        assert!(
            window.try_find("agents-empty").is_none(),
            "a failed read is not an empty list"
        );
        assert!(
            window.try_find("agents-editor").is_none(),
            "no draft without a list"
        );
    })
    .expect("test window");
    fixture.fail_list.store(false, Ordering::Release);
    act(window, &page, cx, |page, _, cx| page.refresh(cx));
    cx.read(|cx| assert_eq!(page.read(cx).agents().len(), 4));
}

#[gpui_kit::test]
fn agents_settings_an_edit_autosaves_only_its_difference(cx: &mut TestAppContext) {
    let fixture = fixture();
    let (window, _, page) = open_reviewer(&fixture, cx);
    act(window, &page, cx, |page, window, cx| {
        page.request_save(window, cx)
    });
    assert!(
        writes(&fixture).is_empty(),
        "an unchanged form writes nothing"
    );
    act(window, &page, cx, |page, window, cx| {
        page.set_mode(AgentMode::All, window, cx);
    });
    let sent = writes(&fixture);
    assert_eq!(sent.len(), 1);
    assert!(sent[0].is("PATCH", "/api/config/agents/reviewer"));
    assert_eq!(sent[0].body["mode"], "all");
    assert_eq!(sent[0].body["model"], "anthropic/claude#high");
    assert_eq!(
        sent[0].body["request"],
        json!({"headers": {"x-team": "a"}, "body": {"temperature": 0.3, "seed": 7}})
    );
    assert!(
        sent[0].body.get("color").is_none(),
        "an untouched colour is left"
    );
    assert!(
        sent[0].body.get("permissions").is_none(),
        "unchanged rules are not sent"
    );
    act(window, &page, cx, |page, window, cx| {
        page.request_save(window, cx)
    });
    assert_eq!(
        writes(&fixture).len(),
        1,
        "the saved form is not sent again"
    );
    act(window, &page, cx, |page, window, cx| {
        page.set_color("#3e63dd".into(), window, cx);
        page.set_model(String::new(), window, cx);
    });
    let sent = writes(&fixture);
    assert_eq!(sent.len(), 3, "each change is its own write");
    assert_eq!(sent[2].body["color"], "#3e63dd");
    assert_eq!(
        sent[2].body["model"],
        Value::Null,
        "no model clears the override and its variant"
    );
    assert_eq!(stored(&fixture, "reviewer")["config"]["color"], "#3e63dd");
}

#[gpui_kit::test]
fn agents_settings_a_failed_save_keeps_the_edit_and_retry_sends_it(cx: &mut TestAppContext) {
    let fixture = fixture();
    let (window, _, page) = open_reviewer(&fixture, cx);
    fixture.fail_writes.store(true, Ordering::Release);
    act(window, &page, cx, |page, window, cx| {
        set_system(page, "Kept edit", window, cx);
        page.request_save(window, cx);
    });
    cx.read(|cx| {
        let page = page.read(cx);
        assert!(page.has_failed_writes());
        assert_eq!(page.form(cx).expect("form").system, "Kept edit");
        assert_eq!(
            page.editor
                .as_ref()
                .and_then(|editor| editor.saved.as_ref())
                .map(|saved| saved.system.as_str()),
            Some("Be careful"),
            "a failed write does not move the baseline"
        );
        assert_eq!(
            page.notice.as_deref(),
            Some("Couldn't save: Failed to update agent")
        );
    });
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("agents-save-failed-retry").is_some());
    })
    .expect("test window");
    fixture.fail_writes.store(false, Ordering::Release);
    act(window, &page, cx, |page, _, cx| {
        page.retry_requested = true;
        cx.notify();
    });
    assert_eq!(
        stored(&fixture, "reviewer")["config"]["system"],
        "Kept edit"
    );
    cx.read(|cx| assert!(!page.read(cx).has_failed_writes()));
}

#[gpui_kit::test]
fn agents_settings_rules_are_written_in_place_before_the_fields(cx: &mut TestAppContext) {
    let fixture = fixture();
    let (window, _, page) = open_reviewer(&fixture, cx);
    act(window, &page, cx, |page, window, cx| {
        page.set_key_effect("read", Some(PermissionEffect::Allow), window, cx);
    });
    let sent = writes(&fixture);
    assert_eq!(sent.len(), 1, "a rules edit sends the rules alone");
    assert_eq!(
        sent[0].body,
        json!({"permissions": [
            {"action": "shell", "resource": "git push *", "effect": "allow"},
            {"action": "*", "resource": "*", "effect": "ask"},
            {"action": "read", "resource": "*", "effect": "allow"},
        ]})
    );
    // A failed rules write stops the field write of the same save.
    fixture.fail_writes.store(true, Ordering::Release);
    act(window, &page, cx, |page, window, cx| {
        page.set_global(Some(PermissionEffect::Deny), window, cx);
        set_system(page, "Not yet", window, cx);
        page.request_save(window, cx);
    });
    cx.read(|cx| {
        let page = page.read(cx);
        assert!(page.has_failed_writes());
        assert_eq!(
            page.notice.as_deref(),
            Some("Couldn't save: Failed to save permissions")
        );
    });
    assert!(
        writes(&fixture)
            .iter()
            .all(|write| write.body.get("system").is_none()),
        "a failed rules write stops the field write behind it"
    );
    fixture.fail_writes.store(false, Ordering::Release);
    act(window, &page, cx, |page, window, cx| {
        page.request_save(window, cx)
    });
    let entry = stored(&fixture, "reviewer");
    assert_eq!(
        entry["rules"][1]["effect"], "deny",
        "the agent wildcard changed in place"
    );
    assert_eq!(entry["config"]["system"], "Not yet");
}

#[gpui_kit::test]
fn agents_settings_a_failed_rules_read_offers_retry_and_edits_nothing(cx: &mut TestAppContext) {
    let fixture = fixture();
    fixture.fail_rules.store(true, Ordering::Release);
    let (window, _, page) = open_reviewer(&fixture, cx);
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("agents-permissions-failed-retry").is_some());
    })
    .expect("test window");
    act(window, &page, cx, |page, window, cx| {
        page.set_key_effect("read", Some(PermissionEffect::Allow), window, cx);
    });
    assert!(
        writes(&fixture).is_empty(),
        "rules that were never read are not written"
    );
    fixture.fail_rules.store(false, Ordering::Release);
    act(window, &page, cx, |page, _, cx| {
        page.retry_permissions = true;
        cx.notify();
    });
    cx.read(|cx| {
        let editor = page.read(cx).editor.as_ref().expect("editor");
        assert!(
            editor
                .permissions
                .as_ref()
                .is_some_and(|rules| rules.load == Load::Ready(()))
        );
    });
}

/// The reference's catalog-refresh case: a refresh that carries an older
/// write never replaces the newer draft.
#[gpui_kit::test]
fn agents_settings_a_refresh_during_a_save_keeps_the_newer_draft(cx: &mut TestAppContext) {
    let gate = ResponseGate::new();
    let fixture = gated_fixture(Some(("PATCH", Arc::clone(&gate))));
    let (window, workspace, page) = open_reviewer(&fixture, cx);
    cx.update_window(window, |_, window, cx| {
        page.update(cx, |page, cx| {
            set_system(page, "older", window, cx);
            page.request_save(window, cx);
        });
    })
    .expect("test window");
    gate.entered(cx);
    cx.update_window(window, |_, window, cx| {
        page.update(cx, |page, cx| {
            set_system(page, "newer", window, cx);
            page.prepare_close(window, cx);
            page.read_entity(window, cx);
        });
    })
    .expect("test window");
    let settings = settings(&workspace, cx);
    let pending = settings.update(cx, |settings, cx| settings.take_pending_write(cx));
    assert!(pending.is_some(), "closing waits for both accepted writes");
    gate.release();
    cx.foreground_executor().block_test(async move {
        let _ = pending.expect("close receipt").await;
    });
    settle(window, cx);
    let systems: Vec<_> = writes(&fixture)
        .iter()
        .map(|write| write.body["system"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(
        systems,
        ["older", "newer"],
        "the later edit is written after the first"
    );
    cx.read(|cx| assert_eq!(page.read(cx).form(cx).expect("form").system, "newer"));
    assert_eq!(stored(&fixture, "reviewer")["config"]["system"], "newer");
}

#[gpui_kit::test]
fn agents_settings_a_draft_is_checked_then_created_and_becomes_the_agent(cx: &mut TestAppContext) {
    let fixture = fixture();
    let (window, workspace) = open(&fixture.server, Page::Agents, cx);
    let page = page(&workspace, cx);
    act(window, &page, cx, |page, window, cx| {
        page.create_new(window, cx)
    });
    cx.read(|cx| {
        let editor = page.read(cx).editor.as_ref().expect("draft");
        assert_eq!(editor.name_input.read(cx).value(), "new-agent");
        assert!(
            editor.permissions.is_none(),
            "rules appear once the agent exists"
        );
    });
    act(window, &page, cx, |page, window, cx| {
        let name = page.editor.as_ref().expect("editor").name_input.clone();
        name.update(cx, |input, cx| input.set_value("docs", window, cx));
        set_system(page, "Draft prompt", window, cx);
        // A draft never autosaves.
        page.request_save(window, cx);
        page.create(window, cx);
    });
    assert!(
        writes(&fixture).is_empty(),
        "a taken name is refused locally"
    );
    cx.read(|cx| {
        assert_eq!(
            page.read(cx).notice.as_deref(),
            Some("An agent with this name already exists")
        );
    });
    act(window, &page, cx, |page, window, cx| {
        let name = page.editor.as_ref().expect("editor").name_input.clone();
        name.update(cx, |input, cx| input.set_value("my helper", window, cx));
        page.set_mode(AgentMode::Primary, window, cx);
        page.create(window, cx);
    });
    let sent = writes(&fixture);
    assert_eq!(sent.len(), 1);
    assert!(sent[0].is("POST", "/api/config/agents/my-helper"));
    assert_eq!(
        sent[0].body,
        json!({"mode": "primary", "system": "Draft prompt", "scope": "user"})
    );
    cx.read(|cx| {
        let page = page.read(cx);
        assert_eq!(page.selected.as_deref(), Some("my-helper"));
        let editor = page.editor.as_ref().expect("editor");
        assert!(editor.draft.is_none(), "the draft became the agent");
        assert!(editor.permissions.is_some());
        assert_eq!(page.agents().len(), 5, "the list is read again");
    });
}

#[gpui_kit::test]
fn agents_settings_duplicate_copies_the_stored_entry_into_a_draft(cx: &mut TestAppContext) {
    let fixture = fixture();
    let (window, workspace) = open(&fixture.server, Page::Agents, cx);
    let page = page(&workspace, cx);
    act(window, &page, cx, |page, window, cx| {
        page.duplicate("reviewer".into(), window, cx)
    });
    cx.read(|cx| {
        let page = page.read(cx);
        let editor = page.editor.as_ref().expect("draft");
        assert_eq!(editor.name, "reviewer-copy");
        let draft = editor.draft.as_ref().expect("draft");
        assert_eq!(draft.permissions.len(), 2, "the rules come with the copy");
        assert_eq!(page.form(cx).expect("form").system, "Be careful");
    });
    act(window, &page, cx, |page, window, cx| {
        page.create(window, cx)
    });
    let sent = writes(&fixture);
    assert!(sent[0].is("POST", "/api/config/agents/reviewer-copy"));
    assert_eq!(sent[0].body["permissions"][0]["resource"], "git push *");
    assert_eq!(sent[0].body["steps"], 12);
}

#[gpui_kit::test]
fn agents_settings_disable_enable_and_the_last_primary_agent(cx: &mut TestAppContext) {
    let fixture = fixture();
    let (window, _, page) = open_reviewer(&fixture, cx);
    cx.read(|cx| {
        let page = page.read(cx);
        let build = page.agent("build").expect("build").clone();
        assert!(
            page.can_disable(&build),
            "two primary agents remain choosable"
        );
    });
    act(window, &page, cx, |page, window, cx| {
        page.set_disabled("reviewer".into(), true, window, cx)
    });
    assert_eq!(writes(&fixture)[0].body, json!({"disabled": true}));
    cx.read(|cx| {
        let page = page.read(cx);
        assert!(page.editor.is_none(), "disabling the open agent closes it");
        assert_eq!(page.disabled.len(), 1);
        assert!(
            page.manageable()
                .iter()
                .all(|agent| agent.entry.name != "reviewer")
        );
    });
    act(window, &page, cx, |page, window, cx| {
        page.set_disabled("plan".into(), true, window, cx)
    });
    cx.read(|cx| {
        let page = page.read(cx);
        let build = page.agent("build").expect("build").clone();
        assert!(!page.can_disable(&build), "the last primary agent stays");
    });
    act(window, &page, cx, |page, window, cx| {
        page.set_disabled("reviewer".into(), false, window, cx)
    });
    assert_eq!(writes(&fixture)[2].body, json!({"disabled": null}));
    cx.read(|cx| {
        assert_eq!(
            page.read(cx).notice.as_deref(),
            Some("reviewer is enabled again")
        )
    });
}

#[gpui_kit::test]
fn agents_settings_rename_copies_then_deletes_and_delete_clears_the_selection(
    cx: &mut TestAppContext,
) {
    let fixture = fixture();
    let (window, _, page) = open_reviewer(&fixture, cx);
    act(window, &page, cx, |page, window, cx| {
        page.open_rename("reviewer".into(), window, cx)
    });
    act(window, &page, cx, |page, window, cx| {
        let input = page.rename.as_ref().expect("dialog").input.clone();
        input.update(cx, |input, cx| input.set_value("critic", window, cx));
        page.rename(window, cx);
    });
    let sent = writes(&fixture);
    assert!(sent[0].is("POST", "/api/config/agents/critic"));
    assert_eq!(sent[0].body["system"], "Be careful");
    assert_eq!(sent[0].body["request"]["headers"]["x-team"], "a");
    assert!(sent[1].is("DELETE", "/api/config/agents/reviewer"));
    cx.read(|cx| {
        let page = page.read(cx);
        assert_eq!(page.selected.as_deref(), Some("critic"));
        assert!(page.rename.is_none());
    });
    act(window, &page, cx, |page, window, cx| {
        page.delete("critic".into(), window, cx)
    });
    cx.read(|cx| {
        let page = page.read(cx);
        assert_eq!(page.selected, None);
        assert!(page.editor.is_none());
        assert_eq!(
            page.notice.as_deref(),
            Some("Agent \"critic\" deleted successfully")
        );
    });
    act(window, &page, cx, |page, window, cx| {
        page.delete("build".into(), window, cx)
    });
    cx.read(|cx| {
        assert_eq!(
            page.read(cx).notice.as_deref(),
            Some("Agent definition not found. Nothing was changed.")
        );
    });
}

#[gpui_kit::test]
fn agents_settings_no_save_is_accepted_behind_a_queued_delete(cx: &mut TestAppContext) {
    let gate = ResponseGate::new();
    let fixture = gated_fixture(Some(("DELETE", Arc::clone(&gate))));
    let (window, _, page) = open_reviewer(&fixture, cx);
    cx.update_window(window, |_, window, cx| {
        page.update(cx, |page, cx| page.delete("reviewer".into(), window, cx));
    })
    .expect("test window");
    gate.entered(cx);
    cx.update_window(window, |_, window, cx| {
        page.update(cx, |page, cx| {
            set_system(page, "Would recreate the file", window, cx);
            page.request_save(window, cx);
            page.delete("reviewer".into(), window, cx);
        });
    })
    .expect("test window");
    gate.release();
    settle(window, cx);
    let sent = writes(&fixture);
    assert_eq!(sent.len(), 1, "one delete and no save behind it");
    assert_eq!(stored(&fixture, "reviewer"), Value::Null);
}

#[gpui_kit::test]
fn agents_settings_a_runtime_switch_retires_the_editor_and_its_pending_save(
    cx: &mut TestAppContext,
) {
    let first = fixture();
    let second = fixture();
    let (window, workspace, page) = open_reviewer(&first, cx);
    cx.update_window(window, |_, window, cx| {
        page.update(cx, |page, cx| {
            set_system(page, "Old server edit", window, cx);
            page.request_save(window, cx);
        });
    })
    .expect("test window");
    retarget(&workspace, &second.server, cx);
    settle(window, cx);
    cx.read(|cx| {
        let page = page.read(cx);
        assert!(page.editor.is_none(), "the old server's editor is gone");
        assert_eq!(page.selected, None);
        assert!(!page.has_failed_writes());
        assert_eq!(page.agents().len(), 4, "the new server's list is read");
    });
    assert!(
        writes(&second).is_empty(),
        "the retired edit is never written to the new server"
    );
}

#[gpui_kit::test]
fn agents_settings_search_and_steppers(cx: &mut TestAppContext) {
    let fixture = fixture();
    let (window, _, page) = open_reviewer(&fixture, cx);
    act(window, &page, cx, |page, window, cx| {
        let search = page.search.as_ref().expect("search").0.clone();
        search.update(cx, |input, cx| input.set_value("docs", window, cx));
        page.query = "docs".into();
        cx.notify();
    });
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("agents-row-docs").is_some());
        assert!(
            window.try_find("agents-row-build").is_none(),
            "the query narrows the list"
        );
    })
    .expect("test window");
    // An empty field steps from its fallback, as `NumberInput` does.
    act(window, &page, cx, |page, window, cx| {
        page.clear_number(1, window, cx);
        page.step_number(1, StepAction::Increment, window, cx);
    });
    let sent = writes(&fixture);
    assert_eq!(
        sent.last().expect("write").body["request"]["body"]["top_p"],
        1.0
    );
}
