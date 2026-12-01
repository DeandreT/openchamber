//! Unsent Chat actions through the workspace, its journal and a recording filesystem.

use std::path::{Component, Path};

use gpui_kit::{Context, Window};
use openchamber_native_core::chat_roots::ChatRoots;
use openchamber_native_core::draft::{Draft, DraftKey, DraftTarget};
use openchamber_native_core::ids::SessionId;
use openchamber_native_core::session_index::SessionChange;
use openchamber_native_transport::session_create::{CreateSession, SessionObservation};

use super::super::unit_d_close_support::ResponseHold;
use super::*;
use crate::chat_draft::NewSession;
use crate::files_view::PanelSurface;

const TEXT: &str = "Unsent Chat text";
const MARK: &[u8] = b"somebody's notes\n";

/// Only these tests give the fixture a Chats root. All delete requests are
/// recorded by the HTTP server and refused without touching the filesystem.
pub(super) fn files_reply(journal: &Path, request: &Request) -> Option<(u16, Value)> {
    let route = request.path.strip_prefix("/api/fs/")?.split('?').next()?;
    let home = journal.parent()?.parent()?;
    let root = home.join("chats");
    if !root.is_dir() {
        return None;
    }
    match (request.method.as_str(), route) {
        ("POST", "delete") => Some((403, json!({"error":"fixture keeps all files"}))),
        ("GET", "git-dirs") => Some((200, json!({"repositories":[]}))),
        ("GET", "home") => Some((200, json!({"home":home,"chatsRoot":root}))),
        ("POST", "mkdir") => {
            let body: Value = serde_json::from_slice(&request.body).expect("mkdir body");
            let path = Path::new(body["path"].as_str().expect("mkdir path"));
            let suffix = path.strip_prefix(&root).expect("mkdir inside the fixture");
            let mut components = suffix.components();
            assert!(matches!(
                (components.next(), components.next(), components.next()),
                (Some(Component::Normal(_)), Some(Component::Normal(_)), None)
            ));
            fs::create_dir_all(path).expect("fixture creates the requested Chat folder");
            Some((200, json!({"success":true})))
        }
        _ => None,
    }
}

struct Chat {
    window: AnyWindowHandle,
    workspace: Entity<Workspace>,
    key: DraftKey,
    neighbors: [DraftKey; 2],
}

impl Chat {
    fn start(cx: &mut TestAppContext, fixture: &Fixture, server: &Server) -> Self {
        let root = fixture.0.join("chats");
        fs::create_dir(&root).expect("fresh Chats root");
        let session = tests::key(server.endpoint.as_str(), "ses_existing");
        let (window, workspace) = open(cx, server, fixture, &session);
        ready(cx, &workspace);
        let (key, neighbors) = cx
            .update_window(window, |_, window, cx| {
                workspace.update(cx, |state, cx| {
                    let roots =
                        ChatRoots::from_home_info(fixture.0.to_str(), root.to_str(), None, None)
                            .expect("fixture roots");
                    state
                        .send_catalog
                        .insert_test_directory(roots.configured().to_owned(), test_send_catalog());
                    state.topology.chat_roots = Some(roots);
                    state.session_admission.roots_ready = true;
                    configure_send(state, &session, window, cx);
                    state.open_new_session(NewSession::Chat, window, cx);
                    let key = state.chat_draft_key().expect("named Chat");
                    let neighbors = [
                        DraftKey::new(
                            key.runtime().clone(),
                            "/neighbor",
                            DraftTarget::NewSession(crate::workspace::PROJECT_DRAFT_ID.into()),
                        ),
                        DraftKey::new(
                            RuntimeId::from("other-runtime"),
                            key.directory(),
                            key.target().clone(),
                        ),
                    ]
                    .map(|key| key.expect("neighbor key"));
                    for neighbor in &neighbors {
                        let draft = Draft::new("Neighbor caption");
                        state.save_draft_preview(neighbor, &draft, cx);
                        state.drafts.save(neighbor.clone(), draft);
                    }
                    state
                        .composer
                        .update(cx, |editor, cx| editor.set_value(TEXT, window, cx));
                    state.save_composer_draft(cx);
                    state.prepare_chat_draft(window, cx);
                    (key, neighbors)
                })
            })
            .expect("Chat opens");
        Self {
            window,
            workspace,
            key,
            neighbors,
        }
    }

    fn update<T>(
        &self,
        cx: &mut TestAppContext,
        action: impl FnOnce(&mut Workspace, &mut Window, &mut Context<Workspace>) -> T,
    ) -> T {
        cx.update_window(self.window, |_, window, cx| {
            self.workspace
                .update(cx, |state, cx| action(state, window, cx))
        })
        .expect("Chat window")
    }

    fn prepared(&self, cx: &mut TestAppContext) {
        wait(cx, |cx| {
            cx.read(|cx| {
                self.workspace.read(cx).chat_prepared_directory().as_deref()
                    == Some(self.key.directory())
            })
        });
    }

    fn settled(&self, cx: &mut TestAppContext) {
        wait(cx, |cx| {
            cx.read(|cx| {
                !self
                    .workspace
                    .read(cx)
                    .chat_drafts
                    .holds_runtime(self.key.runtime())
            })
        });
    }

    fn mark(&self) -> PathBuf {
        let path = Path::new(self.key.directory()).join("keep.txt");
        fs::write(&path, MARK).expect("marker in the server-allocated folder");
        path
    }

    fn check_neighbors(&self, cx: &mut TestAppContext) {
        cx.read(|cx| {
            let state = self.workspace.read(cx);
            for neighbor in &self.neighbors {
                assert_eq!(
                    state.drafts.get(neighbor),
                    Some(&Draft::new("Neighbor caption"))
                );
                assert_eq!(
                    state
                        .draft_previews
                        .get(neighbor)
                        .map(|title| title.as_ref()),
                    Some("Neighbor caption")
                );
            }
        });
    }
}

fn delete_requests(server: &Server) -> Vec<String> {
    server
        .requests
        .lock()
        .expect("requests")
        .iter()
        .filter(|request| request.path == "/api/fs/delete")
        .map(|request| {
            serde_json::from_slice::<Value>(&request.body).expect("delete body")["path"]
                .as_str()
                .expect("delete path")
                .to_owned()
        })
        .collect()
}

fn return_to_host(cx: &mut TestAppContext, chat: &Chat, server: &Server) {
    chat.update(cx, |state, window, cx| {
        let connection = state.connection.as_mut().expect("connected workspace");
        connection.config.endpoint = server.endpoint.clone();
        connection.client = Some(
            ServerClient::new(server.endpoint.clone(), Credential::None).expect("fixture client"),
        );
        connection.generation += 1;
        state.switch_runtime(
            RuntimeId::new(server.endpoint.as_str().to_owned()),
            window,
            cx,
        );
        state.chat_roots_read(false, window, cx);
        state.retry_failed_chat_roots(window, cx);
    });
    wait(cx, |cx| {
        cx.read(|cx| chat.workspace.read(cx).session_admission.roots_ready)
    });
    chat.settled(cx);
    assert!(
        server
            .requests
            .lock()
            .expect("requests")
            .iter()
            .any(|request| { request.method == "GET" && request.path == "/api/fs/home" })
    );
}

#[gpui_kit::test]
fn retarget_releases_the_prepared_folder_across_host_return(cx: &mut TestAppContext) {
    let fixture = Fixture::new();
    let (server, _) = creation_server(fixture.journal(), Outcome::Success, false);
    let chat = Chat::start(cx, &fixture, &server);
    chat.prepared(cx);
    let marker = chat.mark();
    chat.update(cx, |state, window, cx| {
        state.move_draft_to("/project", window, cx);
        assert_eq!(state.composer.read(cx).value().as_ref(), TEXT);
        assert_eq!(
            state
                .composer_key
                .as_ref()
                .expect("project draft")
                .directory(),
            "/project"
        );
        assert!(!state.draft_previews.contains_key(&chat.key));
    });
    chat.settled(cx);
    let before_return = delete_requests(&server);
    let other_fixture = Fixture::new();
    fs::create_dir(other_fixture.0.join("chats")).expect("second host's root");
    let (other, _) = creation_server(other_fixture.journal(), Outcome::Success, false);
    return_to_host(cx, &chat, &other);
    return_to_host(cx, &chat, &server);
    chat.check_neighbors(cx);
    let next = chat.update(cx, |state, window, cx| {
        state.open_new_session(NewSession::Chat, window, cx);
        state.chat_draft_key().expect("next Chat")
    });
    close(cx, chat.window, &chat.workspace);
    assert_eq!(fs::read(marker).expect("original marker"), MARK);
    assert_eq!(
        (
            before_return,
            delete_requests(&other),
            delete_requests(&server)
        ),
        (
            Vec::<String>::new(),
            Vec::<String>::new(),
            Vec::<String>::new()
        ),
        "delete requests at retarget, on the other host, and after returning; marked {}",
        chat.key.directory()
    );
    assert_ne!(next, chat.key, "the next Chat has a new folder");
}

#[gpui_kit::test]
fn discard_with_a_late_mkdir_leaves_the_folder_and_its_files(cx: &mut TestAppContext) {
    let fixture = Fixture::new();
    let (hold, gate) = ResponseHold::exact("POST", "/api/fs/mkdir");
    let (server, _) =
        creation_server_with_holds(fixture.journal(), Outcome::Success, false, vec![gate]);
    let chat = Chat::start(cx, &fixture, &server);
    wait(cx, |_| hold.has_reached());
    let marker = chat.mark();
    chat.update(cx, |state, window, cx| {
        state.discard_draft(&chat.key, window, cx)
    });
    hold.release();
    chat.settled(cx);
    chat.check_neighbors(cx);
    let next = chat.update(cx, |state, window, cx| {
        assert!(state.composer.read(cx).value().is_empty());
        assert!(state.drafts.get(&chat.key).is_none());
        assert!(!state.draft_previews.contains_key(&chat.key));
        state.open_new_session(NewSession::Chat, window, cx);
        state.chat_draft_key().expect("next Chat")
    });
    close(cx, chat.window, &chat.workspace);
    assert_eq!(
        fs::read(marker).expect("marker after mkdir completes"),
        MARK
    );
    assert_eq!(
        delete_requests(&server),
        Vec::<String>::new(),
        "late mkdir for {}",
        chat.key.directory()
    );
    assert_ne!(next, chat.key);
}

#[gpui_kit::test]
fn discard_releases_its_folder_when_a_saved_session_uses_it(cx: &mut TestAppContext) {
    let fixture = Fixture::new();
    let (server, _) = creation_server(fixture.journal(), Outcome::Success, false);
    let chat = Chat::start(cx, &fixture, &server);
    chat.prepared(cx);
    let marker = chat.mark();
    let client =
        ServerClient::new(server.endpoint.clone(), Credential::None).expect("independent client");
    let network = crate::network::Network::new().expect("client network");
    let id = SessionId::from("ses_associated");
    let request =
        CreateSession::new(id.clone(), chat.key.directory(), None, None).expect("fixture session");
    let session = network
        .handle()
        .block_on(client.create_session(&request))
        .expect("session associated before discard");
    chat.update(cx, |state, window, cx| {
        let _ = state.sessions.apply([SessionChange::Created(session)]);
        assert_eq!(state.composer.read(cx).value().as_ref(), TEXT);
        state.discard_draft(&chat.key, window, cx);
    });
    chat.settled(cx);
    chat.check_neighbors(cx);
    let next = chat.update(cx, |state, window, cx| {
        assert!(!state.draft_previews.contains_key(&chat.key));
        assert!(state.composer.read(cx).value().is_empty());
        state.open_new_session(NewSession::Chat, window, cx);
        state.chat_draft_key().expect("next Chat")
    });
    close(cx, chat.window, &chat.workspace);
    assert!(matches!(
        network
            .handle()
            .block_on(client.lookup_session(&id, chat.key.directory())),
        Ok(SessionObservation::Found(_))
    ));
    assert_eq!(fs::read(marker).expect("associated session's file"), MARK);
    assert_eq!(delete_requests(&server), Vec::<String>::new());
    assert_ne!(next, chat.key, "discard released its own reference");
}

#[gpui_kit::test]
fn first_send_keeps_its_prepared_folder_while_the_composer_moves(cx: &mut TestAppContext) {
    let fixture = Fixture::new();
    let (server, _) = creation_server(fixture.journal(), Outcome::Success, true);
    let chat = Chat::start(cx, &fixture, &server);
    chat.prepared(cx);
    let marker = chat.mark();
    chat.update(cx, |state, window, cx| {
        state.toggle_panel(PanelSurface::Git, cx);
        let palette = cx.global::<Palette>().clone();
        let direction = crate::locale::strings(cx).direction();
        assert!(
            state
                .render_side_panel(&palette, direction, window, cx)
                .is_some()
        );
    });
    wait(cx, |_| {
        server.requests.lock().expect("requests").iter().any(|r| {
            r.path.starts_with("/api/fs/git-dirs?")
                && server
                    .endpoint
                    .url(&r.path)
                    .query_pairs()
                    .any(|(name, path)| name == "path" && path == chat.key.directory())
        })
    });
    assert_eq!(create_count(&server), 0, "Git discovery precedes Send");
    chat.update(cx, |state, window, cx| state.submit(window, cx));
    wait(cx, |_| create_count(&server) == 1);
    chat.update(cx, |state, window, cx| {
        assert!(
            state
                .creations
                .iter()
                .any(|(_, attempt)| attempt.source == chat.key)
        );
        state.move_draft_to("/project", window, cx);
    });
    server.release_prompt.store(true, Ordering::Release);
    wait(cx, |_| server.prompt_count() == 1);
    chat.check_neighbors(cx);
    close(cx, chat.window, &chat.workspace);
    let requests = server.requests.lock().expect("requests");
    let created = requests
        .iter()
        .find(|r| r.path == "/api/session" && r.method == "POST")
        .expect("first Send create");
    let body: Value = serde_json::from_slice(&created.body).expect("create body");
    assert_eq!(body["location"]["directory"], chat.key.directory());
    let id = body["id"].as_str().expect("created ID");
    assert!(
        requests
            .iter()
            .any(|r| r.path == format!("/api/session/{id}/prompt"))
    );
    drop(requests);
    assert_eq!(create_count(&server), 1);
    assert_eq!(delete_requests(&server), Vec::<String>::new());
    assert_eq!(fs::read(marker).expect("sent session's marker"), MARK);
}

#[path = "chat_folder_reopen_tests.rs"]
mod reopen;

#[path = "chat_folder_owner_tests.rs"]
mod owners;

fn type_in_composer(cx: &mut TestAppContext, handle: AnyWindowHandle, text: &str) {
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.input(text, cx);
    })
    .expect("committed input in the focused composer");
    cx.run_until_parked();
}
