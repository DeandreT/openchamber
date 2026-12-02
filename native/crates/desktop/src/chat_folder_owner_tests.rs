//! Discard through the sidebar while the real composer, catalog and journal are active.

use std::collections::HashMap;

use gpui_kit::ElementId;
use openchamber_native_core::composer_selection::{SelectionOwner, SelectionSnapshot};

use super::*;
use crate::mutation_journal::{JournalError, JournalView};

const NEIGHBOR: &str = "Keep this draft on the other host";
const AFTER: &str = "First Send after background discard";

struct Host {
    server: Server,
    files: Fixture,
}

impl Host {
    fn new(outcome: Outcome) -> Self {
        let files = Fixture::new();
        fs::create_dir(files.0.join("chats")).expect("host Chats root");
        let (server, _) = creation_server(files.journal(), outcome, false);
        Self { server, files }
    }

    fn session(&self) -> SessionKey {
        tests::key(self.server.endpoint.as_str(), "ses_existing")
    }

    fn mkdir_paths(&self) -> Vec<String> {
        self.server
            .requests
            .lock()
            .expect("requests")
            .iter()
            .filter(|r| r.method == "POST" && r.path == "/api/fs/mkdir")
            .map(|r| {
                serde_json::from_slice::<Value>(&r.body).expect("mkdir")["path"]
                    .as_str()
                    .expect("requested path")
                    .to_owned()
            })
            .collect()
    }
}

fn picker_catalog() -> DirectoryCatalog {
    let mut catalog = test_send_catalog();
    let Load::Ready(agents) = &mut catalog.agents else {
        unreachable!()
    };
    let mut agent = agents[0].clone();
    agent.name = "writer".into();
    agents.push(agent);
    let Load::Ready(providers) = &mut catalog.providers else {
        unreachable!()
    };
    let models = &mut providers[0].models;
    let mut model = models[0].clone();
    model.id = "alternate".into();
    models.push(model);
    catalog
}

struct ComposerWindow {
    handle: AnyWindowHandle,
    workspace: Entity<Workspace>,
}

impl ComposerWindow {
    fn open(cx: &mut TestAppContext, profile: &Fixture, host: &Host) -> Self {
        let (handle, workspace) = open(cx, &host.server, profile, &host.session());
        cx.simulate_window_resize(
            handle,
            gpui_kit::size(gpui_kit::px(1280.0), gpui_kit::px(800.0)),
        );
        ready(cx, &workspace);
        Self { handle, workspace }
    }

    fn update<T>(
        &self,
        cx: &mut TestAppContext,
        f: impl FnOnce(&mut Workspace, &mut Window, &mut Context<Workspace>) -> T,
    ) -> T {
        cx.update_window(self.handle, |_, w, cx| {
            self.workspace.update(cx, |s, cx| f(s, w, cx))
        })
        .expect("workspace")
    }

    /// The preexisting slot is read before any action that could restore or name a folder.
    fn visit(&self, cx: &mut TestAppContext, host: &Host) -> Option<String> {
        self.update(cx, |s, w, cx| {
            let session = host.session();
            if s.runtime != session.runtime {
                let conn = s.connection.as_mut().expect("connected");
                conn.config.endpoint = host.server.endpoint.clone();
                conn.client = Some(
                    ServerClient::new(conn.config.endpoint.clone(), Credential::None)
                        .expect("loopback"),
                );
                conn.generation += 1;
                s.switch_runtime(session.runtime.clone(), w, cx);
            }
            let root = host.files.0.join("chats");
            s.topology.chat_roots =
                ChatRoots::from_home_info(host.files.0.to_str(), root.to_str(), None, None);
            s.session_admission.roots_ready = true;
            let retained = s.chat_prepared_directory();
            s.work_status_open = false;
            s.work_status_overlay = false;
            s.sidebar_open = true;
            configure_send(s, &session, w, cx);
            let settings = s.send_catalog.settings.as_mut().expect("fixture settings");
            settings.default_model = Some("provider/model".into());
            settings.default_agent = Some("agent".into());
            for dir in ["/project", root.to_str().expect("Chats root")] {
                s.send_catalog
                    .insert_test_directory(dir.to_owned(), picker_catalog());
            }
            s.rebuild_sidebar();
            retained
        })
    }

    fn chat(&self, cx: &mut TestAppContext) {
        self.update(cx, |s, w, cx| s.open_new_session(NewSession::Chat, w, cx));
    }

    fn type_text(&self, cx: &mut TestAppContext, text: &str) -> SelectionOwner {
        type_in_composer(cx, self.handle, text);
        self.update(cx, |s, _, cx| {
            let owner = s.selection_owner().expect("current owner");
            assert_eq!(s.composer.read(cx).value().as_ref(), text);
            assert_eq!(
                s.drafts.get(&owner.draft).expect("committed draft").text,
                text
            );
            owner
        })
    }

    fn wait_prepared(&self, cx: &mut TestAppContext, owner: &SelectionOwner) {
        wait(cx, |cx| {
            cx.read(|cx| {
                self.workspace.read(cx).chat_prepared_directory().as_deref()
                    == Some(owner.draft.directory())
            })
        });
    }

    fn click(&self, cx: &mut TestAppContext, id: &str) {
        cx.update_window(self.handle, |_, w, cx| {
            w.render_frame(cx);
            w.click(ElementId::Name(id.to_owned().into()), cx);
        })
        .expect("rendered control");
        cx.run_until_parked();
    }

    fn dismiss(&self, cx: &mut TestAppContext, owner: &SelectionOwner) {
        let id = self.update(cx, |s, _, _| {
            let row = s.draft_rows[&owner.draft];
            s.sidebar_list.scroll_to_reveal_item(row);
            format!("{}:discard", s.sidebar_items[row].key())
        });
        self.click(cx, &id);
        self.update(cx, |s, _, _| {
            assert!(s.drafts.get(&owner.draft).is_none());
            assert!(!s.draft_previews.contains_key(&owner.draft));
        });
        wait(cx, |cx| {
            cx.read(|cx| {
                !self
                    .workspace
                    .read(cx)
                    .chat_drafts
                    .holds_runtime(owner.draft.runtime())
            })
        });
    }

    fn pick(&self, cx: &mut TestAppContext, owner: &SelectionOwner) {
        for (trigger, option) in [
            ("composer-agent", "composer-agent-option:writer"),
            ("composer-model", "composer-model-option:provider/alternate"),
        ] {
            self.click(cx, trigger);
            self.click(cx, option);
        }
        self.update(cx, |s, _, _| {
            let picked = s
                .composer_selections
                .get(owner)
                .expect("render opened the catalog");
            assert!(picked.manual().model && picked.manual().agent);
            let value = picked.selection();
            assert_eq!(value.agent_name.as_deref(), Some("writer"));
            assert_eq!(value.model.expect("chosen model").model_id, "alternate");
        });
    }
}

#[gpui_kit::test]
fn background_discard_then_new_session_accepts_typing_and_first_send(cx: &mut TestAppContext) {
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
    fs::write(&marker, MARK).expect("old folder exists");

    let session = host.session().session;
    app.update(cx, |s, w, cx| s.select_session(session.clone(), w, cx));
    let viewed = app.type_text(cx, "Keep this session draft");
    assert_eq!(
        viewed.draft.target(),
        &DraftTarget::Session(session.clone())
    );
    let before = app.update(cx, |s, _, _| s.drafts.get(&viewed.draft).cloned());
    app.dismiss(cx, &old);
    app.update(cx, |s, w, cx| {
        assert_eq!(s.selected.as_ref(), Some(&session));
        assert_eq!(s.selection_owner().as_ref(), Some(&viewed));
        assert_eq!(s.drafts.get(&viewed.draft), before.as_ref());
        assert_eq!(
            s.composer.read(cx).value().as_ref(),
            "Keep this session draft"
        );
        s.show_new_session(w, cx);
        assert!(s.new_session_view_active());
    });

    let next = app.type_text(cx, AFTER);
    // Observe even if no mkdir was started. Waiting for success here would hide
    // which directory received the edit and whether a click could send it.
    wait(cx, |cx| {
        cx.read(|cx| {
            !app.workspace
                .read(cx)
                .chat_drafts
                .holds_runtime(next.draft.runtime())
        })
    });
    let (prepared, enabled) = app.update(cx, |s, _, _| {
        (s.chat_prepared_directory(), s.can_create_connected())
    });
    app.click(cx, "composer-submit");
    wait(cx, |cx| {
        cx.read(|cx| {
            let s = app.workspace.read(cx);
            s.creation_tasks.is_empty()
                && s.mutation_tasks.is_empty()
                && !s.chat_drafts.holds_runtime(next.draft.runtime())
        })
    });
    let admitted = app.update(cx, |state, _, _| {
        state
            .send_attempts
            .iter()
            .filter(|(session, attempt)| {
                &session.runtime == next.draft.runtime()
                    && attempt.owner.directory() == next.draft.directory()
                    && attempt.prompt.text == AFTER
                    && attempt.admission == Admission::Admitted
            })
            .map(|(session, attempt)| {
                (
                    session.session.to_string(),
                    attempt.prompt.message_id.to_string(),
                )
            })
            .collect::<Vec<_>>()
    });
    // Read the other host's ready slot before root reconciliation on return.
    let other_folder = app.visit(cx, &other);
    app.update(cx, |s, _, _| {
        assert_eq!(s.drafts.get(&viewed.draft), before.as_ref());
        assert_eq!(
            s.drafts
                .get(&neighbor.draft)
                .expect("other host draft")
                .text,
            NEIGHBOR
        );
    });
    close(cx, app.handle, &app.workspace);
    let dirs = host.mkdir_paths();
    let creates = create_count(&host.server);
    let prompts = host.server.prompt_count();
    let deletes = delete_requests(&host.server);
    assert_eq!(fs::read(marker).expect("discarded folder's marker"), MARK);
    let requests = host.server.requests.lock().expect("requests");
    let post = |path: &str| {
        requests
            .iter()
            .find(|request| request.method == "POST" && request.path == path)
            .map(|request| serde_json::from_slice::<Value>(&request.body).expect("POST body"))
    };
    let create = post("/api/session").unwrap_or(Value::Null);
    let prompt = create["id"]
        .as_str()
        .and_then(|id| post(&format!("/api/session/{id}/prompt")))
        .unwrap_or(Value::Null);
    eprintln!(
        "background discard: {}",
        json!({
            "old":old.draft.directory(), "committedTo":next.draft.directory(), "prepared":prepared,
            "sendEnabled":enabled, "mkdir":dirs, "create":creates, "prompt":prompts, "delete":deletes,
            "createdSession":create["id"], "createdDirectory":create["location"]["directory"],
            "firstPrompt":prompt["text"], "messageId":prompt["id"], "admitted":admitted,
            "viewedDraftKept":true, "otherSlot":other_folder, "expectedOtherSlot":neighbor.draft.directory(),
            "otherMkdir":other.mkdir_paths(), "otherDelete":delete_requests(&other.server), "markerKept":true
        })
    );
    assert_eq!(other_folder.as_deref(), Some(neighbor.draft.directory()));
    assert_eq!(other.mkdir_paths(), [neighbor.draft.directory()]);
    assert!(delete_requests(&other.server).is_empty());
    assert_ne!(old.draft, next.draft);
    assert_eq!(prepared.as_deref(), Some(next.draft.directory()));
    assert!(enabled);
    assert_eq!(dirs, [old.draft.directory(), next.draft.directory()]);
    assert!(deletes.is_empty());
    assert_eq!((creates, prompts), (1, 1));
    assert_eq!(create["location"]["directory"], next.draft.directory());
    assert_eq!(prompt["text"], AFTER);
    assert_eq!(
        admitted,
        [(
            create["id"].as_str().expect("session ID").to_owned(),
            prompt["id"].as_str().expect("message ID").to_owned()
        )]
    );
}

type Choices = HashMap<SelectionOwner, SelectionSnapshot>;

fn retained(choices: &Choices, retired: &[SelectionOwner], shown: &SelectionOwner) -> usize {
    choices
        .keys()
        .filter(|key| *key != shown && retired.contains(key))
        .count()
}

// Exercise the save boundary with the actual reopened journal, including the
// staged destination. Only the additional ordinary owners are synthetic.
fn check_selection_limit(saved: &JournalSnapshot, shown: &SelectionOwner) {
    let mut records = saved.selections.clone();
    for index in records.len()..4097 {
        let draft = DraftKey::new(
            shown.draft.runtime().clone(),
            &format!("/limit/{index}"),
            shown.draft.target().clone(),
        )
        .expect("valid owner");
        records.push((
            SelectionOwner {
                draft,
                project: None,
            },
            SelectionSnapshot::default(),
        ));
    }
    let validate = |count| {
        JournalView {
            selections: &records[..count],
            ..JournalView::from(saved)
        }
        .validate()
    };
    validate(4096).expect("the version 9 journal accepts 4096 choices");
    assert!(matches!(
        validate(4097),
        Err(JournalError::Invalid("selection count limit exceeded"))
    ));
}

#[gpui_kit::test]
fn discarding_chats_retires_only_unowned_journal_selections(cx: &mut TestAppContext) {
    let host = Host::new(Outcome::Success);
    let other = Host::new(Outcome::Rejected);
    let app = ComposerWindow::open(cx, &host.files, &other);
    app.visit(cx, &other);
    let other_session = app.type_text(cx, "Keep this other session's choices");
    app.pick(cx, &other_session);
    app.chat(cx);
    let source = app.type_text(cx, "Keep this First Send for retry");
    app.wait_prepared(cx, &source);
    app.pick(cx, &source);
    app.click(cx, "composer-submit");
    wait(cx, |cx| {
        cx.read(|cx| {
            app.workspace
                .read(cx)
                .creations
                .checks
                .values()
                .any(|check| *check == CreationCheck::NotObserved)
        })
    });
    let (pending, target) = app.update(cx, |s, _, _| {
        let (key, attempt) = s.creations.iter().next().expect("unresolved First Send");
        assert_eq!(attempt.source, source.draft);
        let (to, _) = s
            .composer_selections
            .snapshot()
            .into_iter()
            .find(|(_, value)| value.staged_from.as_ref() == Some(&source))
            .expect("staged selection");
        assert_eq!(
            to.draft.target(),
            &DraftTarget::Session(key.session.clone())
        );
        (key.clone(), to)
    });
    app.update(cx, |s, w, cx| s.focus_composer(w, cx));
    let later = app.type_text(cx, "Discard only this later typing");
    assert_eq!(later, source);
    app.dismiss(cx, &later);

    app.visit(cx, &host);
    app.update(cx, |s, w, cx| {
        s.show_new_session(w, cx);
        s.choose_draft_project("/project", w, cx);
    });
    let project = app.type_text(cx, "Keep the project draft");
    app.pick(cx, &project);
    app.chat(cx);
    let mut retired = Vec::new();
    let mut counts = Vec::new();
    for text in ["Discard the first Chat", "Discard the second Chat"] {
        let owner = app.type_text(cx, text);
        app.wait_prepared(cx, &owner);
        app.pick(cx, &owner);
        app.dismiss(cx, &owner);
        retired.push(owner);
        app.update(cx, |s, _, _| {
            let choices = s.composer_selections.snapshot().into_iter().collect();
            counts.push(retained(
                &choices,
                &retired,
                &s.selection_owner().expect("shown Chat"),
            ));
        });
    }
    let shown = app.type_text(cx, "Keep the new Chat");
    app.wait_prepared(cx, &shown);
    close(cx, app.handle, &app.workspace);
    drop(app);

    let wire: Value =
        serde_json::from_slice(&fs::read(host.files.journal()).expect("same profile"))
            .expect("journal JSON");
    assert_eq!(wire["version"], 9);
    let disk: Choices = {
        let (_lock, LoadedJournal::Present(saved)) =
            MutationJournal::open(&host.files.journal()).expect("closed profile")
        else {
            panic!("saved journal")
        };
        check_selection_limit(&saved, &shown);
        assert!(saved.drafts.iter().any(|(key, draft)| key == &project.draft && draft.text == "Keep the project draft"));
        assert!(
            saved
                .drafts
                .iter()
                .any(|(key, draft)| key == &shown.draft && draft.text == "Keep the new Chat")
        );
        saved.selections.into_iter().collect()
    };
    let reopened = ComposerWindow::open(cx, &host.files, &host);
    let restored: Choices = reopened.update(cx, |s, _, _| {
        let attempt = s.creations.get(&pending).expect("retryable after reload");
        assert_eq!(attempt.source, source.draft);
        assert_eq!(attempt.phase, CreationPhase::Uncertain);
        assert_eq!(attempt.prompt.text, "Keep this First Send for retry");
        assert_eq!(
            attempt
                .prompt
                .model
                .as_ref()
                .expect("captured model")
                .model_id,
            "alternate"
        );
        assert_eq!(attempt.prompt.agent.as_deref(), Some("writer"));
        s.composer_selections.snapshot().into_iter().collect()
    });
    close(cx, reopened.handle, &reopened.workspace);
    for choices in [&disk, &restored] {
        for owner in [&project, &other_session, &target] {
            let choice = &choices[owner];
            assert_eq!(choice.inherited.agent_name.as_deref(), Some("writer"));
            assert_eq!(
                choice.inherited.model.as_ref().expect("model").model_id,
                "alternate"
            );
            assert!(choice.manual.agent && choice.manual.model);
        }
        assert_eq!(choices[&target].staged_from.as_ref(), Some(&source));
    }
    let on_disk = retained(&disk, &retired, &shown);
    let reloaded = retained(&restored, &retired, &shown);
    assert_eq!(create_count(&other.server), 1);
    assert_eq!(other.server.prompt_count(), 0);
    assert_eq!(create_count(&host.server), 0);
    let fresh = &disk[&shown];
    eprintln!(
        "selection retirement: {}",
        json!({
            "discarded":retired.iter().map(|owner| owner.draft.directory()).collect::<Vec<_>>(),
            "shown":shown.draft.directory(), "retainedAfterEach":counts, "retiredOnDisk":on_disk,
            "retiredAfterReopen":reloaded, "journalRecords":disk.len(), "sameProfile":true,
            "journalVersion":wire["version"], "limitAccepted":4096, "countRejected":4097,
            "freshModel":fresh.inherited.model.as_ref().map(|m| m.model_id.as_str()),
            "freshAgent":fresh.inherited.agent_name, "manualModel":fresh.manual.model, "manualAgent":fresh.manual.agent,
            "delete":delete_requests(&host.server), "otherDelete":delete_requests(&other.server),
            "otherRuntimeChoiceKept":true, "projectChoiceKept":true, "pendingSelectionKept":true
        })
    );
    assert_ne!(retired[0], retired[1]);
    assert!(!retired.contains(&shown));
    assert_eq!(counts, [0, 0]);
    assert_eq!((on_disk, reloaded), (0, 0));
    assert!(delete_requests(&host.server).is_empty());
    assert!(delete_requests(&other.server).is_empty());
    for choices in [&disk, &restored] {
        let choice = &choices[&shown];
        assert!(!choice.manual.agent && !choice.manual.model);
        assert_eq!(choice.inherited.agent_name.as_deref(), Some("agent"));
        assert_eq!(
            choice
                .inherited
                .model
                .as_ref()
                .expect("default model")
                .model_id,
            "model"
        );
    }
}

#[path = "focus_controls.rs"]
mod focused;
