//! Three caller-level controls, compiled only in the private desktop test image.

use super::*;
use crate::journal_worker::CommitOutcome;
use crate::mutation_journal::Owner;
use crate::selection_storage::StoredSelection;
use crate::ui_memory::UiMemory;

const FIRST: &str = "First message with the submitted choice";
const SECOND: &str = "Second draft while create is held";
const PENDING: &str = "Unrelated retryable First Send";
const REOPEN: &str = "OC6_FOCUS_REOPEN";
const RESTART_TEST: &str = concat!(
    "recovery_tests::creation_tests::chat_folder_tests::owners::focused::",
    "empty_starter_retargets_then_reopens"
);
const SEND_TEST: &str = concat!(
    "recovery_tests::creation_tests::chat_folder_tests::owners::focused::",
    "resolving_first_send_promotes_later_typing_and_choice"
);

fn dismiss_visible_row(app: &ComposerWindow, cx: &mut TestAppContext, owner: &SelectionOwner) {
    let row = app.update(cx, |s, _, _| {
        let i = s.draft_rows[&owner.draft];
        s.sidebar_list.scroll_to_reveal_item(i);
        s.sidebar_items[i].key().to_string()
    });
    cx.update_window(app.handle, |_, w, cx| {
        w.render_frame(cx);
        let open = ElementId::Name(format!("{row}:open").into());
        let discard = ElementId::Name(format!("{row}:discard").into());
        let before = w.find(discard.clone()).visible();
        w.hover(open, cx);
        w.render_frame(cx);
        let after = w.find(discard).visible();
        eprintln!("discard row {row}: visible before hover {before}, after hover {after}");
        assert!(after, "the actual discard button is visible");
    }).expect("render draft row");
    app.dismiss(cx, owner);
}

fn writes(server: &Server) -> Vec<Value> {
    server.requests.lock().expect("HTTP requests").iter()
        .filter(|r| !matches!(r.method.as_str(), "GET" | "HEAD" | "OPTIONS"))
        .map(|r| json!({"method":r.method,"path":r.path,
            "body":serde_json::from_slice::<Value>(&r.body).ok()}))
        .collect()
}

fn output_path(name: &str) -> PathBuf {
    PathBuf::from(std::env::var_os("OC6_FOCUS_EVIDENCE").expect("private output")).join(name)
}

fn write_evidence(name: &str, bytes: &[u8]) {
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(output_path(name))
        .expect("new evidence file")
        .write_all(bytes)
        .expect("write evidence");
}

fn phase(name: &str, value: Value) -> Value {
    write_evidence(
        &format!("{name}.json"),
        &serde_json::to_vec_pretty(&value).expect("phase JSON"),
    );
    eprintln!("observed {name}");
    value
}

fn disk(path: &Path, name: &str) -> Value {
    let bytes = fs::read(path).expect("production journal exists");
    write_evidence(name, &bytes);
    let wire: Value = serde_json::from_slice(&bytes).expect("journal JSON");
    assert_eq!(wire["version"], 9);
    wire
}

fn raw(key: &DraftKey) -> Value {
    json!(Owner::capture(key))
}

fn rows<'a>(wire: &'a Value, field: &str) -> &'a [Value] {
    wire[field].as_array().expect("journal array").as_slice()
}

fn ordinary<'a>(records: &'a [Value], key: &Value) -> Vec<&'a Value> {
    records
        .iter()
        .filter(|r| r["owner"] == *key && r["staged_from"].is_null())
        .collect()
}

fn choice_rows(state: &Workspace) -> Vec<Value> {
    state
        .composer_selections
        .snapshot()
        .iter()
        .map(|(key, item)| json!(StoredSelection::capture(key, item)))
        .collect()
}

fn owner_key(owner: &SelectionOwner) -> Value {
    json!({"owner":raw(&owner.draft), "project":owner.project.as_ref().map(ToString::to_string)})
}

fn wire_choice<'a>(records: &'a [Value], key: &Value) -> Option<&'a Value> {
    records
        .iter()
        .find(|r| r["owner"] == key["owner"] && r["project"] == key["project"])
}

fn current(app: &ComposerWindow, cx: &mut TestAppContext) -> SelectionOwner {
    app.update(cx, |s, _, _| s.selection_owner().expect("visible composer"))
}

fn focus(app: &ComposerWindow, cx: &mut TestAppContext) {
    app.update(cx, |s, w, cx| s.focus_composer(w, cx));
}

fn settle_folders(app: &ComposerWindow, cx: &mut TestAppContext) {
    wait(cx, |cx| {
        cx.read(|cx| {
            let s = app.workspace.read(cx);
            !s.chat_drafts.holds_runtime(&s.runtime)
        })
    });
}

fn inspect(app: &ComposerWindow, cx: &mut TestAppContext) -> Value {
    let controls = cx
        .update_window(app.handle, |_, w, cx| {
            w.render_frame(cx);
            let label = |id: &str| {
                w.try_find(ElementId::Name(id.to_owned().into()))
                    .and_then(|element| element.label().map(|s| s.to_owned()))
            };
            let send = w.try_find(ElementId::Name("composer-submit".into()));
            json!({
                "modelLabel":label("composer-model"), "agentLabel":label("composer-agent"),
                 "effortLabel":label("composer-variant"), "sendVisible":send.as_ref().is_some_and(|b| b.visible()),
                "sendDisabled":send.and_then(|b| b.disabled())
            })
        })
        .expect("render workspace outside its entity borrow");
    app.update(cx, |s, _, cx| {
        let slot = s.chat_draft_key();
        let choice = s.catalog_selection().map(|(dir, selected)| {
            json!({"config":dir, "agent":selected.agent_name, "model":selected.model.map(|m|
                json!({"provider":m.provider_id,"model":m.model_id,"variant":m.variant}))})
        });
        json!({
            "selected":s.selected.as_ref().map(ToString::to_string),
            "composer":s.selection_owner().as_ref().map(owner_key), "text":s.composer.read(cx).value().to_string(),
            "committed":s.composer_key.as_ref().and_then(|k| s.drafts.get(k)).map(|d| d.text.as_str()),
            "slot":slot.as_ref().map(raw), "slotExists":slot.as_ref().map(|k| Path::new(k.directory()).is_dir()),
            "slotDraft":slot.as_ref().and_then(|k| s.drafts.get(k)).map(|d| d.text.as_str()),
            "prepared":s.chat_prepared_directory(), "canCreate":s.can_create_connected(), "picker":choice,
            "controls":controls, "selections":choice_rows(s)
        })
    })
}

fn snapshot_save(app: &ComposerWindow, cx: &mut TestAppContext) {
    // Observe an ordinary producer save and a FIFO checkpoint on its own writer.
    let mut receipt = app.update(cx, |s, _, cx| {
        s.start_background_save(cx);
        s.attachment_worker().expect("live worker").flush()
    });
    wait(cx, |_| match receipt.try_recv() {
        Ok(result) => {
            assert_eq!(result, Ok(CommitOutcome::Durable));
            true
        }
        Err(tokio::sync::oneshot::error::TryRecvError::Empty) => false,
        Err(error) => panic!("lost writer checkpoint: {error}"),
    });
}

fn observe_folders(
    app: &ComposerWindow,
    cx: &mut TestAppContext,
    host: &Host,
    other: &Host,
    marker: &Path,
    neighbor: &SelectionOwner,
) -> Value {
    let view = inspect(app, cx);
    let caption = app.update(cx, |s, _, _| {
        s.draft_previews.get(&neighbor.draft).map(ToString::to_string)
    });
     json!({"view":view, "mkdir":host.mkdir_paths(), "otherMkdir":other.mkdir_paths(), "writes":writes(&host.server),
           "marker":fs::read(marker).ok(), "neighbor":caption,
           "delete":delete_requests(&host.server), "otherDelete":delete_requests(&other.server)})
}

#[gpui_kit::test]
fn editing_selected_session_after_background_discard(cx: &mut TestAppContext) {
    let host = Host::new(Outcome::AdmitFirstPrompt);
    let other = Host::new(Outcome::Success);
    let app = ComposerWindow::open(cx, &host.files, &other);
    app.visit(cx, &other);
    app.chat(cx);
    let neighbor = app.type_text(cx, NEIGHBOR);
    app.wait_prepared(cx, &neighbor);
    app.visit(cx, &host);
    app.chat(cx);
    let old = app.type_text(cx, TEXT);
    app.wait_prepared(cx, &old);
    let marker = Path::new(old.draft.directory()).join("keep.txt");
    fs::write(&marker, MARK).expect("allocated Chat marker");
    let session = host.session().session;
    app.update(cx, |s, w, cx| s.select_session(session.clone(), w, cx));
    let viewed = app.type_text(cx, "Session text");
    assert_eq!(viewed.draft.target(), &DraftTarget::Session(session.clone()));
    let observe = |cx: &mut TestAppContext, name: &str| {
        phase(name, observe_folders(&app, cx, &host, &other, &marker, &neighbor))
    };
    let before = observe(cx, "1-before-discard");
    dismiss_visible_row(&app, cx, &old);
    let discarded = observe(cx, "1-after-discard");
    assert_eq!(current(&app,cx), viewed);
    assert_eq!(discarded["view"]["text"], "Session text");
    focus(&app, cx);
    type_in_composer(cx, app.handle, " plus committed input");
    settle_folders(&app, cx);
    let edited = observe(cx, "1-before-navigation");
    close(cx, app.handle, &app.workspace);
    let saved = disk(&host.files.journal(), "1-close.v9.json");
    let old_dirs = json!([old.draft.directory()]);
    let continued = "Session text plus committed input";
    let text_at = |key: &DraftKey, value: &str| {
        rows(&saved, "drafts").iter().any(|d| d["owner"] == raw(key) && d["text"] == value)
    };
    verdict("1", json!({
        "viewedSessionStayedSelected":([&before,&discarded,&edited]).iter().all(|p|
            p["view"]["selected"] == session.as_str() && p["view"]["composer"] == owner_key(&viewed)),
        "sessionReceivedInput":before["view"]["text"] == "Session text" && discarded["view"]["text"] == "Session text"
            && edited["view"]["text"] == continued && edited["view"]["committed"] == continued && text_at(&viewed.draft, continued),
        "noHiddenMkdir":([&before,&discarded,&edited]).iter().all(|p| p["mkdir"] == old_dirs)
            && [&discarded,&edited].iter().all(|p| p["view"]["prepared"].is_null()
                 && p["view"]["slotExists"] != true && p["view"]["slotDraft"].is_null()),
        "onlyExpectedJournalEdits":before["writes"]==discarded["writes"] && discarded["writes"]==edited["writes"]
            && json!(writes(&host.server))==edited["writes"] && !text_at(&old.draft,TEXT)
            && rows(&saved,"drafts").iter().filter(|d| d["text"]==continued).count()==1,
        "markerAndNeighbor":([&before,&discarded,&edited]).iter().all(|p|
            p["marker"] == json!(MARK) && p["neighbor"] == NEIGHBOR && p["otherMkdir"] == json!([neighbor.draft.directory()])
            && p["delete"] == json!([]) && p["otherDelete"] == json!([])) && text_at(&neighbor.draft, NEIGHBOR)
    }));
}

fn pick_model(app: &ComposerWindow, cx: &mut TestAppContext, id: &str) {
    app.click(cx, "composer-model");
    app.click(cx, &format!("composer-model-option:provider/{id}"));
}

fn captured_posts(server: &Server) -> Vec<Value> {
    server.requests.lock().expect("requests").iter()
        .filter(|r| r.method == "POST" && (r.path == "/api/session" || r.path.ends_with("/prompt")))
        .map(|r| json!({"path":r.path, "body":serde_json::from_slice::<Value>(&r.body).expect("fixture body")}))
        .collect()
}

fn is_choice(row: Option<&Value>, agent: &str, model: &str) -> bool {
    row.is_some_and(|r| r["inherited"]["agent"] == agent && r["inherited"]["model"]["provider"] == "provider"
        && r["inherited"]["model"]["model"] == model && r["manual_model"] == true)
}

#[gpui_kit::test]
fn resolving_first_send_promotes_later_typing_and_choice(cx: &mut TestAppContext) {
    if let Some(args) = std::env::var_os(REOPEN) {
        restart_child(cx, serde_json::from_slice(args.as_encoded_bytes()).expect("profile arguments"));
        return;
    }
    let files = Fixture::new();
    fs::create_dir(files.0.join("chats")).expect("Chats root");
    fs::write(files.0.join("serve-focus-settings"), b"echo the successful send's effort").unwrap();
    let (server, _) = creation_server(files.journal(), Outcome::AdmitFirstPrompt, true);
    let host = Host { server, files };
    let app = ComposerWindow::open(cx, &host.files, &host);
    app.visit(cx, &host);
    install_third_model(&app, cx, &host);
    app.chat(cx);
    let a = app.type_text(cx, FIRST);
    app.wait_prepared(cx, &a);
    let marker = Path::new(a.draft.directory()).join("keep.txt");
    fs::write(&marker, MARK).expect("first folder marker");
    app.click(cx, "composer-agent");
    app.click(cx, "composer-agent-option:writer");
    // Both messages have a distinct, non-default model.
    pick_model(&app, cx, "first-bound");
    let first = phase("2-before-submit", inspect(&app, cx));
    assert_eq!(first["picker"]["model"]["model"], "first-bound");
    app.click(cx, "composer-submit");
    wait(cx, |_| create_count(&host.server) == 1);
    let (created, message, destination) = app.update(cx, |s, _, _| {
        let (key, attempt) = s.creations.iter().next().expect("held creation");
        assert_eq!(attempt.source, a.draft);
        assert_eq!(attempt.prompt.text, FIRST);
        let (to, _) = s.composer_selections.snapshot().into_iter()
            .find(|(_, v)| v.staged_from.as_ref() == Some(&a)).expect("submitted choice is staged");
        (key.clone(), attempt.prompt.message_id.to_string(), owner_key(&to))
    });
    focus(&app, cx);
    assert_eq!(app.type_text(cx, SECOND), a);
    pick_model(&app, cx, "alternate");
    let held = phase("2-while-held", inspect(&app, cx));
    assert_eq!(held["picker"]["model"]["model"], "alternate");
    assert_eq!(host.server.prompt_count(), 0);
    assert!(!host.server.release_prompt.load(Ordering::Acquire));
    let at_create = {
        let requests = host.server.requests.lock().unwrap();
        let create = requests.iter().find(|r| r.method=="POST" && r.path=="/api/session").unwrap();
        create.journal.as_ref().unwrap()["creations"][0].clone()
    };
    assert_eq!(at_create["session"],created.session.as_str());
    assert_eq!(at_create["prompt"]["message_id"],message);
    phase("2-create-recorded-reply-held", json!({"captureBeforePOST":at_create,
        "promptCount":host.server.prompt_count(),"posts":captured_posts(&host.server),"held":true}));
    snapshot_save(&app, cx);
    let pending = disk(&host.files.journal(), "2-held.v9.json");
    host.server.release_prompt.store(true, Ordering::Release);
    wait(cx, |cx| cx.read(|cx| {
        let s = app.workspace.read(cx);
        s.creation_tasks.is_empty() && s.mutation_tasks.is_empty()
    }));
    let promoted = phase("2-after-resolution", inspect(&app, cx));
    let b = current(&app, cx);
    snapshot_save(&app, cx);
    let saved = disk(&host.files.journal(), "2-promoted.v9.json");
    let posts = captured_posts(&host.server);
    let admitted = app.update(cx, |s, _, _| {
        s.send_attempts.iter().filter(|(key, _)| *key == &created)
            .map(|(_, attempt)| json!({"owner":raw(&attempt.owner),"id":attempt.prompt.message_id.as_str(),
                "text":attempt.prompt.text,"agent":attempt.prompt.agent,"model":attempt.prompt.model.as_ref().map(|m| &m.model_id),
                "admitted":attempt.admission==Admission::Admitted})).collect::<Vec<_>>()
    });
    phase("2-session-and-http", json!({"posts":posts,"session":created.session.as_str(),
        "folder":a.draft.directory(),"message":message,"destination":destination,"attempts":admitted}));
    // No earlier discard or manual reselect can mask the ownership transfer.
    assert_ne!(b.draft, a.draft, "a distinct promoted folder is required to exercise its discard");
    assert!(app.update(cx, |s,_,_| s.draft_rows.contains_key(&b.draft)), "promoted draft row is visible");
    assert_eq!(admitted.len(),1);
    assert_eq!(admitted[0]["admitted"],true);
    dismiss_visible_row(&app, cx, &b);
    let discarded = phase("2-after-discard", inspect(&app, cx));
    wait(cx, |_| writes(&host.server).iter().any(|r| r["method"]=="PUT" &&
        r["path"].as_str().is_some_and(|p|p.starts_with("/api/config/settings?"))));
    phase("2-close-entry", json!({"writes":writes(&host.server),"effortWriteFailed":app.update(cx,
        |s,_,_| s.effort_preferences.has_failed_writes())}));
    close(cx, app.handle, &app.workspace);
    drop(app);
    let closed = disk(&host.files.journal(), "2-discarded.v9.json");
    let before_restart_writes = writes(&host.server);
    let live = restart_steps::child_process(&host, "2", SEND_TEST);
    let resaved: Value = serde_json::from_slice(&fs::read(output_path("2-child-close.v9.json")).unwrap()).unwrap();
    let network = crate::network::Network::new().expect("independent client network");
    let client = ServerClient::new(host.server.endpoint.clone(), Credential::None).expect("fixture client");
    let found = network.handle().block_on(client.lookup_session(&created.session,a.draft.directory()));
    let adopted_record = match found.expect("independent session lookup") {
        SessionObservation::Found(session) => json!({"id":session.id.as_str(),"directory":session.directory,
            "agent":session.agent,"model":session.model.map(|m|json!([m.provider_id,m.model_id,m.variant]))}),
        SessionObservation::NotObserved => Value::Null,
    };
    phase("2-independent-lookup",json!({"record":adopted_record,"writes":writes(&host.server)}));
    let adopted = adopted_record==json!({"id":created.session.as_str(),"directory":a.draft.directory(),
        "agent":"writer","model":["provider","first-bound",null]});
    let send = posts.iter().find(|r| r["path"] == format!("/api/session/{}/prompt",created.session));
    let create = posts.iter().find(|r| r["path"] == "/api/session");
    let stage = wire_choice(rows(&pending, "selections"), &destination);
    let a_raw = raw(&a.draft);
    let b_raw = raw(&b.draft);
    let before_rows = rows(&saved, "selections");
    let after_rows = rows(&closed, "selections");
    verdict("2", json!({
        "firstCaptured":is_choice(stage,"writer","first-bound") && stage.is_some_and(|r| r["staged_from"] == json!([a_raw,a.project.as_ref().map(ToString::to_string)]))
            && create.is_some_and(|r| r["body"]["id"] == created.session.as_str() && r["body"]["location"]["directory"] == a.draft.directory()
                && r["body"]["agent"] == "writer" && r["body"]["model"]["id"] == "first-bound"),
        "firstMessage":posts.len() == 2 && send.is_some_and(|r| r["body"]["id"] == message && r["body"]["text"] == FIRST)
            && admitted.len()==1 && admitted[0]["owner"]==destination["owner"] && admitted[0]["id"]==message
            && admitted[0]["model"]=="first-bound" && admitted[0]["agent"]=="writer" && admitted[0]["text"]==FIRST && admitted[0]["admitted"]==true,
        "firstSessionKeptChoice":([before_rows,after_rows]).iter().all(|r|
            is_choice(wire_choice(r,&destination),"writer","first-bound") &&
             wire_choice(r,&destination).is_some_and(|v| v["staged_from"].is_null())),
        "afterRestartFirstSessionChoiceAndRecord":adopted && [&live,&resaved].iter().all(|v|
            is_choice(wire_choice(rows(v,"selections"), &destination), "writer", "first-bound")),
        "afterRestartFirstPrompt":rows(&live,"attempts").iter().any(|r| r["id"]==message
            && r["owner"]==destination["owner"] && r["session"]==created.session.as_str())
            && rows(&resaved,"attempts").iter().any(|r| r["session"]==created.session.as_str()
                && r["prompt"]==at_create["prompt"] && r["draft"]["owner"]==destination["owner"]),
        "afterRestartNoDeadDraftKeys":([&live,&resaved]).iter().all(|v|
            ordinary(rows(v,"selections"),&a_raw).is_empty() && ordinary(rows(v,"selections"),&b_raw).is_empty()),
        "noReplay":captured_posts(&host.server)==posts && posts.len()==2
            && before_restart_writes==writes(&host.server) && before_restart_writes.iter().filter(|r|
                r["method"]=="PUT" && r["path"].as_str().is_some_and(|p|p.starts_with("/api/config/settings?"))).count()==1,
        "secondDraftMoved":promoted["selected"].is_null() && promoted["text"]==SECOND && promoted["committed"]==SECOND
            && rows(&saved,"drafts").iter().any(|r| r["owner"]==b_raw && r["text"]==SECOND)
            && !rows(&saved,"drafts").iter().any(|r| r["owner"]==a_raw),
        "secondPickerMoved":promoted["picker"]==held["picker"] && promoted["controls"]["modelLabel"]==held["controls"]["modelLabel"]
            && !held["controls"]["modelLabel"].is_null() && held["controls"]["modelLabel"]!=first["controls"]["modelLabel"]
            && is_choice(wire_choice(before_rows,&owner_key(&b)),"writer","alternate"),
        "ordinaryAWasRetired":([before_rows,after_rows]).iter().all(|r| ordinary(r,&a_raw).is_empty())
            && ordinary(rows(&promoted,"selections"),&a_raw).is_empty() && ordinary(rows(&discarded,"selections"),&a_raw).is_empty(),
        "discardRetiredB":ordinary(after_rows,&b_raw).is_empty() && !rows(&closed,"drafts").iter().any(|r| r["owner"]==b_raw)
            && discarded["text"]=="", "folderLeftAlone":fs::read(marker).ok().as_deref()==Some(MARK) && delete_requests(&host.server).is_empty()
    }));
}

fn install_third_model(app: &ComposerWindow, cx: &mut TestAppContext, host: &Host) {
    app.update(cx, |s, _, cx| {
        let mut catalog = picker_catalog();
        let Load::Ready(providers) = &mut catalog.providers else { unreachable!() };
        let mut model = providers[0].models[0].clone();
        model.id = "first-bound".into();
        providers[0].models.push(model);
        s.send_catalog.insert_test_directory(host.files.0.join("chats").to_str().unwrap().to_owned(), catalog);
        cx.notify();
    });
}

fn verdict(case: &str, checks: Value) {
    let failed: Vec<_> = checks.as_object().expect("named conditions").iter()
        .filter(|(_, pass)| pass.as_bool() != Some(true)).map(|(name,_)| name.clone()).collect();
    phase(&format!("{case}-verdict"), json!({"checks":checks,"failed":failed}));
    assert!(failed.is_empty(), "reached product assertions: {failed:?}");
}

#[path = "focus_restart.rs"]
mod restart_steps;
use restart_steps::{restart_parent, restart_child};

#[gpui_kit::test]
fn empty_starter_retargets_then_reopens(cx: &mut TestAppContext) {
    if let Some(args) = std::env::var_os(REOPEN) {
        restart_child(cx, serde_json::from_slice(args.as_encoded_bytes()).expect("fixture identities"));
    } else {
        restart_parent(cx);
    }
}
