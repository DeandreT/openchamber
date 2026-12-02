use super::*;
use std::process::Command;

fn staged_neighbor(app: &ComposerWindow, cx: &mut TestAppContext, host: &Host) -> Value {
    app.visit(cx, host);
    let session = current(app, cx);
    app.pick(cx, &session);
    assert!(app.update(cx, |s, _, _| s.drafts.get(&session.draft).is_none()));
    app.chat(cx);
    let source = app.type_text(cx, PENDING);
    app.wait_prepared(cx, &source);
    app.pick(cx, &source);
    app.click(cx, "composer-submit");
    wait(cx, |cx| cx.read(|cx| app.workspace.read(cx).creations.checks.values()
        .any(|check| *check == CreationCheck::NotObserved)));
    app.update(cx, |s, _, _| {
        let (session_id, attempt) = s.creations.iter().next().expect("retryable first send");
        assert_eq!(attempt.source, source.draft);
        let (to, _) = s.composer_selections.snapshot().into_iter()
            .find(|(_, v)| v.staged_from.as_ref() == Some(&source)).expect("staged choice");
        json!({"emptySession":owner_key(&session),"source":owner_key(&source),
               "to":owner_key(&to),"session":session_id.session.as_str(),"message":attempt.prompt.message_id.as_str()})
    })
}

fn recovery_state(app: &ComposerWindow, cx: &mut TestAppContext) -> Value {
    app.update(cx, |s, _, _| {
        json!({
            "composer":s.composer_key.as_ref().map(raw),
            "slot":s.chat_draft_key().as_ref().map(raw),
            "drafts":s.drafts.iter().map(|(k,d)| json!({"owner":raw(k),"text":d.text})).collect::<Vec<_>>(),
            "captions":s.draft_previews.iter().map(|(k,t)| json!({"owner":raw(k),"caption":t.to_string()})).collect::<Vec<_>>(),
            "selections":choice_rows(s),
             "starter_captures":s.starters.captures.iter().map(|c| json!({"owner":raw(&c.owner),"id":c.id.as_str(),"project":c.project})).collect::<Vec<_>>(),
             "attempts":s.send_attempts.iter().map(|(k,a)| json!({"owner":raw(&a.owner),"session":k.session.as_str(),
                 "id":a.prompt.message_id.as_str(),"admission":format!("{:?}",a.admission)})).collect::<Vec<_>>(),
            "creations":s.creations.iter().map(|(k,c)| json!({"owner":raw(&c.source),"session":k.session.as_str(),"id":c.prompt.message_id.as_str(),
                "text":c.prompt.text,"phase":format!("{:?}",c.phase),"model":c.prompt.model.as_ref().map(|m| &m.model_id),"agent":c.prompt.agent})).collect::<Vec<_>>()
        })
    })
}

pub(super) fn restart_child(cx: &mut TestAppContext, args: Value) {
    let case = args["case"].as_str().expect("case");
    assert!(matches!(case,"2"|"3"));
    let journal = std::env::current_dir().expect("same fixture").join("profile/drafts-and-sends.json");
    assert_eq!(journal.to_str(), args["journal"].as_str());
    let profile = journal.parent().unwrap();
    let endpoint = Endpoint::parse(args["endpoint"].as_str().expect("fixture endpoint")).unwrap();
    let session = tests::key(endpoint.as_str(), "ses_existing");
    let memory = UiMemory::load(profile);
    let destination = memory.draft_destination(session.runtime.as_str());
    phase(&format!("{case}-child-entry"), json!({"pid":std::process::id(),"profile":profile,"endpoint":endpoint.as_str(),
        "remembered":format!("{destination:?}")}));
    cx.update(|cx| cx.set_global(memory));
    let (handle, workspace) = open_profile(cx, &endpoint, journal.clone(), &session);
    ready(cx, &workspace);
    let app = ComposerWindow { handle, workspace };
    // Read before a fixture visit or project selection can hydrate a picker.
    phase(&format!("{case}-after-drain"), recovery_state(&app, cx));
    snapshot_save(&app, cx);
    disk(&journal, &format!("{case}-next-save.v9.json"));
    close(cx, app.handle, &app.workspace);
    drop(app);
    disk(&journal, &format!("{case}-child-close.v9.json"));
}

pub(super) fn child_process(host: &Host, case: &str, test: &str) -> Value {
    let args = json!({"case":case,"journal":host.files.journal(),"endpoint":host.server.endpoint.as_str()});
    let image = std::env::current_exe().expect("same test image");
    let output = Command::new(&image)
        .args(["--exact",test,"--nocapture","--test-threads=1"])
        .current_dir(&host.files.0)
        .env(REOPEN,args.to_string()).output().expect("fresh process");
    write_evidence(&format!("{case}-hydration-child.stdout"), &output.stdout);
    write_evidence(&format!("{case}-hydration-child.stderr"), &output.stderr);
    phase(&format!("{case}-child-exit"), json!({"exit":output.status.code(),"parentPid":std::process::id(),
        "image":image,"test":test}));
    assert!(output.status.success(), "fresh hydration failed: {}", String::from_utf8_lossy(&output.stderr));
    let read = |name: &str| -> Value { serde_json::from_slice(&fs::read(output_path(name)).unwrap()).unwrap() };
    let child = read(&format!("{case}-child-entry.json"));
    assert_ne!(child["pid"], std::process::id());
    assert_eq!(child["endpoint"],args["endpoint"]);
    if case=="3" {
        assert_eq!(child["remembered"],"Some(Project(\"/project\"))");
    }
    read(&format!("{case}-after-drain.json"))
}

pub(super) fn restart_parent(cx: &mut TestAppContext) {
    let other = Host::new(Outcome::Rejected);
    let files = Fixture::new();
    let root = files.0.join("chats");
    fs::create_dir(&root).expect("fixture Chats");
    fs::write(files.0.join("serve-focus-starter"), b"fixture").unwrap();
    // Construct the encoded request target, not a second network client.
    let mut url = Endpoint::parse("http://127.0.0.1:1").unwrap().url("api/magic-prompts");
    url.query_pairs_mut().append_pair("sessionDirectory", root.to_str().unwrap());
    let (hold, gate) = ResponseHold::exact("GET", &format!("{}?{}",url.path(),url.query().unwrap()));
    let (server, _) = creation_server_with_holds(files.journal(), Outcome::Success, false, vec![gate]);
    let host = Host { server, files };
    let journal = host.files.journal();
    cx.update(|cx| cx.set_global(UiMemory::load(journal.parent().unwrap())));
    let app = ComposerWindow::open(cx, &host.files, &other);
    let pending = staged_neighbor(&app, cx, &other);
    let pending_folder = pending["source"]["owner"]["directory"].as_str().unwrap();
    let pending_marker = Path::new(pending_folder).join("uncertain.txt");
    fs::write(&pending_marker, MARK).expect("pending creation's allocated folder");
    app.visit(cx, &host);
    app.chat(cx);
    let chat = current(&app, cx);
    app.pick(cx, &chat);
    let empty = phase("3-empty-chat", inspect(&app, cx));
    assert_eq!(empty["text"], "");
    assert!(empty["committed"].is_null());
    app.click(cx, "starter-global-command-explore");
    wait(cx, |_| hold.has_reached());
    let capture = app.update(cx, |s,_,_| s.starters.captures.iter()
        .find(|c| c.owner==chat.draft).expect("chip captured empty Chat").clone());
    assert_eq!(capture.draft, Draft::default());
    assert_eq!(capture.preset_text, "/explore");
    app.click(cx, "choose-project");
    app.click(cx, "project-option:/project");
    let project = current(&app, cx);
    assert_eq!(project.draft.directory(), "/project", "retarget while the override reply is still held");
    assert!(app.update(cx, |s,_,_| s.starters.captures.get(&capture.id).is_some()
        && !s.starters.focus_override_rendered(&capture.id)));
    phase("3-retargeted-before-reply",json!({"original":owner_key(&chat),"current":owner_key(&project),
        "heldRequest":format!("{}?{}",url.path(),url.query().unwrap()),"capture":capture.id.as_str(),"rendered":false}));
    hold.release();
    wait(cx, |cx| cx.read(|cx| app.workspace.read(cx).starters.focus_override_rendered(&capture.id)));
    settle_folders(&app, cx);
    app.pick(cx, &project);
    let mut hidden = recovery_state(&app, cx);
    hidden["renderedForOriginal"] = json!(app.update(cx, |s,_,_| s.starters.focus_override_rendered(&capture.id)));
    hidden["magicRequest"] = json!(host.server.requests.lock().unwrap().iter()
        .filter(|r| r.path.starts_with("/api/magic-prompts?")).map(|r| r.path.clone()).collect::<Vec<_>>());
    hidden["mkdir"] = json!(host.mkdir_paths());
    hidden["creates"] = json!(create_count(&host.server));
    assert_eq!(hidden["magicRequest"],json!([format!("{}?{}",url.path(),url.query().unwrap())]));
    phase("3-rendered-while-hidden", hidden);
    let marker = Path::new(chat.draft.directory()).join("keep.txt");
    fs::write(&marker, MARK).expect("starter allocated this fixture folder");
    close(cx, app.handle, &app.workspace);
    drop(app);
    cx.run_until_parked();
    let first = disk(&journal, "3-before-reopen.v9.json");
    let chat_raw = raw(&chat.draft);
    let cap = rows(&first,"starter_captures").iter().find(|c| c["prompt"]["message_id"]==capture.id.as_str())
        .expect("the closed journal contains the activation");
    assert_eq!(cap["draft"]["owner"], chat_raw);
    assert_eq!(cap["draft"]["text"], "");
    assert_eq!(cap["project"], capture.project);
    assert_eq!(cap["preset_text"], "/explore");
    assert_eq!(cap["prompt"]["agent"], "writer");
    assert_eq!(cap["prompt"]["model"]["model"], "alternate");
    let before_counts = (create_count(&host.server), host.server.prompt_count(),
        create_count(&other.server), other.server.prompt_count());
    let before_writes = writes(&host.server);
    let live = child_process(&host,"3",RESTART_TEST);
    let read = |name: &str| -> Value { serde_json::from_slice(&fs::read(output_path(name)).unwrap()).unwrap() };
    let next = read("3-next-save.v9.json");
    let closed = read("3-child-close.v9.json");
    assert_eq!(closed, serde_json::from_slice::<Value>(&fs::read(&journal).unwrap()).unwrap());
    let project_key = owner_key(&project);
    let staged = &pending["to"];
    let staged_from = json!([pending["source"]["owner"],pending["source"]["project"]]);
    let check_neighbors = |v: &Value| {
        let choices = rows(v,"selections");
        let staged_choice = wire_choice(choices, staged);
        is_choice(wire_choice(choices,&pending["emptySession"]),"writer","alternate")
            && is_choice(wire_choice(choices,&project_key),"writer","alternate")
            && is_choice(staged_choice,"writer","alternate")
            && staged_choice.is_some_and(|r| r["staged_from"]==staged_from)
            && rows(v,"drafts").iter().all(|d| d["owner"]!=pending["emptySession"]["owner"] && d["owner"]!=project_key["owner"])
    };
    let pending_on_disk = |v: &Value| rows(v,"creations").iter().any(|c| c["session"]==pending["session"]
        && c["draft"]["owner"]==pending["source"]["owner"] && c["prompt"]["message_id"]==pending["message"]
        && c["prompt"]["text"]==PENDING && c["prompt"]["agent"]=="writer" && c["prompt"]["model"]["model"]=="alternate");
    let after_counts = (create_count(&host.server),host.server.prompt_count(),create_count(&other.server),other.server.prompt_count());
    verdict("3",json!({
        "savedCaptureHadItsRealPicker":is_choice(wire_choice(rows(&first,"selections"),&owner_key(&chat)),"writer","alternate"),
         "captureDrained":([&live,&next,&closed]).iter().all(|v| rows(v,"starter_captures").is_empty()
             && rows(v,"drafts").iter().all(|d| d["owner"]!=chat_raw)),
         "oldChatHasNoComposerOrOperation":live["composer"]!=chat_raw && live["slot"]!=chat_raw
             && rows(&live,"captions").iter().all(|r| r["owner"]!=chat_raw)
             && rows(&live,"attempts").iter().chain(rows(&live,"creations")).all(|r| r["owner"]!=chat_raw),
         "liveRetiredExactRawKeys":ordinary(rows(&live,"selections"),&chat_raw).is_empty(),
         "nextSaveRetiredExactRawKeys":([&next,&closed]).iter().all(|v| ordinary(rows(v,"selections"),&chat_raw).is_empty()),
         "unrelatedEmptyAndStagedChoices":([&first,&live,&next,&closed]).iter().all(|v| check_neighbors(v)),
         "retryableCreationKept":([&first,&next,&closed]).iter().all(|v| pending_on_disk(v))
            && rows(&live,"creations").iter().any(|c| c["session"]==pending["session"] && c["id"]==pending["message"] && c["phase"]=="Uncertain"),
          "noReplayOrDelete":before_counts==(0,0,1,0) && before_counts==after_counts
              && writes(&host.server)==before_writes
              && delete_requests(&host.server).is_empty() && delete_requests(&other.server).is_empty()
             && host.mkdir_paths()==vec![chat.draft.directory()] && other.mkdir_paths()==vec![pending_folder]
             && fs::read(marker).ok().as_deref()==Some(MARK) && fs::read(pending_marker).ok().as_deref()==Some(MARK)
    }));
}
