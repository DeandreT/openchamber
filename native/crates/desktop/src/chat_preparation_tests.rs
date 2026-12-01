//! Committed editor input, the durable journal, and the managed Chat mkdir route.

use std::path::{Component, Path};

use openchamber_native_core::chat_roots::ChatRoots;
use openchamber_native_core::draft::DraftTarget;

use super::*;
use crate::chat_draft::NewSession;

const DENY_MKDIR: &str = "deny-chat-mkdir";

pub(super) fn files_reply(
    journal: &Path,
    request: &Request,
) -> Option<(&'static str, &'static str)> {
    if request.method != "POST"
        || !matches!(request.path.as_str(), "/api/fs/mkdir" | "/api/fs/delete")
    {
        return None;
    }
    let home = journal.parent()?.parent()?;
    let root = home.join("chats");
    if !root.is_dir() {
        return None;
    }
    let body: Value = serde_json::from_slice(&request.body).expect("Chat filesystem body");
    let path = Path::new(body["path"].as_str().expect("Chat path"));
    let mut suffix = path
        .strip_prefix(&root)
        .expect("Chat is inside the disposable fixture")
        .components();
    assert!(matches!(
        (suffix.next(), suffix.next(), suffix.next()),
        (Some(Component::Normal(_)), Some(Component::Normal(_)), None)
    ));
    if request.path == "/api/fs/delete" {
        fs::remove_dir(path).expect("discard removes the empty fixture folder");
    } else if home.join(DENY_MKDIR).is_file() {
        return Some(("405 Method Not Allowed", "{}"));
    } else {
        fs::create_dir_all(path).expect("fixture creates the named folder");
    }
    Some(("200 OK", r#"{"success":true}"#))
}

fn mkdir_paths(server: &Server) -> Vec<String> {
    server
        .requests
        .lock()
        .expect("fixture requests")
        .iter()
        .filter(|request| request.method == "POST" && request.path == "/api/fs/mkdir")
        .map(|request| {
            let body: Value = serde_json::from_slice(&request.body).expect("mkdir body");
            body["path"].as_str().expect("mkdir path").to_owned()
        })
        .collect()
}

fn exercise_chat_preparation(cx: &mut TestAppContext, deny_first: bool) {
    let fixture = Fixture::new();
    let root = fixture.0.join("chats");
    fs::create_dir(&root).expect("Chats root");
    let deny = fixture.0.join(DENY_MKDIR);
    if deny_first {
        fs::write(&deny, b"").expect("deny mkdir in this fixture");
    }
    let server = Server::new(fixture.journal(), false);
    let key = tests::key(server.endpoint.as_str(), "ses_existing");
    let (handle, workspace) = open(cx, &server, &fixture, &key);
    ready(cx, &workspace);
    let chat = cx
        .update_window(handle, |_, window, cx| {
            let chat = workspace.update(cx, |state, cx| {
                state.work_status_open = false;
                state.work_status_overlay = false;
                state.topology.chat_roots =
                    ChatRoots::from_home_info(fixture.0.to_str(), root.to_str(), None, None);
                state.session_admission.roots_ready = true;
                configure_send(state, &key, window, cx);
                state.open_new_session(NewSession::Chat, window, cx);
                state.chat_draft_key().expect("named Chat")
            });
            window.render_frame(cx);
            chat
        })
        .expect("open Chat in the test window");
    assert!(mkdir_paths(&server).is_empty(), "empty Chat is idle");

    let type_text = |cx: &mut TestAppContext, text: &str| {
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            window.input(text, cx);
        })
        .expect("type through the composer");
    };
    let settle = |cx: &mut TestAppContext| {
        wait(cx, |cx| {
            cx.read(|cx| !workspace.read(cx).chat_drafts.holds_runtime(&key.runtime))
        });
    };

    type_text(cx, "x");
    settle(cx);
    let first = [chat.directory().to_owned()];
    let folder = Path::new(chat.directory());
    assert_eq!(mkdir_paths(&server), first, "visible Chat prepares");
    assert_eq!(folder.is_dir(), !deny_first);
    cx.read(|cx| {
        let state = workspace.read(cx);
        assert_eq!(
            state.chat_prepared_directory().as_deref(),
            (!deny_first).then_some(chat.directory())
        );
        if deny_first {
            assert_eq!(state.composer_key.as_ref(), Some(&chat));
            assert_eq!(
                state.drafts.get(&chat).expect("committed Chat draft").text,
                "x"
            );
        }
    });
    if deny_first {
        // Let GPUI deliver the committed Backspace before changing composer owners.
        cx.update_window(handle, |_, window, cx| window.press("backspace", cx))
            .expect("clear the visible Chat");
        cx.run_until_parked();
        cx.read(|cx| {
            let state = workspace.read(cx);
            assert!(state.selected.is_none());
            assert_eq!(state.composer_key.as_ref(), Some(&chat));
            assert!(state.composer.read(cx).value().is_empty());
            assert!(
                state.drafts.get(&chat).is_none(),
                "committed Backspace removes the saved Chat draft"
            );
        });
    }
    let selected = cx
        .update_window(handle, |_, window, cx| {
            workspace.update(cx, |state, cx| {
                state.select_session(key.session.clone(), window, cx);
                if !deny_first {
                    // Discard the prepared Chat while the selected composer is still empty.
                    state.discard_draft(&chat, window, cx);
                }
                state.composer_key.clone().expect("selected composer")
            })
        })
        .expect("select the existing session");
    assert_eq!(
        selected.target(),
        &DraftTarget::Session(key.session.clone())
    );
    settle(cx);
    assert_eq!(
        mkdir_paths(&server),
        first,
        "selection and discard are idle"
    );
    assert!(!folder.exists());
    cx.read(|cx| {
        let state = workspace.read(cx);
        assert_eq!(state.chat_draft_key().as_ref(), Some(&chat));
        assert!(state.chat_prepared_directory().is_none());
    });

    let text = "Draft for the selected session";
    type_text(cx, text);
    settle(cx);
    let hidden = mkdir_paths(&server);
    cx.read(|cx| {
        let state = workspace.read(cx);
        assert_eq!(state.selected.as_ref(), Some(&key.session));
        assert_eq!(state.composer_key.as_ref(), Some(&selected));
        assert_eq!(
            state.drafts.get(&selected).expect("committed edit").text,
            text
        );
    });
    let hidden_exists = folder.exists();
    cx.update_window(handle, |_, window, cx| {
        workspace.update(cx, |state, cx| {
            state.open_new_session(NewSession::Chat, window, cx);
            assert_eq!(state.composer_key.as_ref(), Some(&chat));
            assert!(state.composer.read(cx).value().is_empty());
        });
    })
    .expect("reopen the empty Chat");
    settle(cx);
    assert_eq!(mkdir_paths(&server), hidden, "empty Chat reopens idle");
    if deny_first {
        fs::remove_file(deny).expect("allow the visible retry");
    }
    type_text(cx, "Visible Chat draft");
    settle(cx);
    let after = mkdir_paths(&server);

    close(cx, handle, &workspace);
    let (_, LoadedJournal::Present(saved)) =
        MutationJournal::open(&fixture.journal()).expect("reopen the saved draft")
    else {
        panic!("ordinary close must save the journal");
    };
    assert!(
        saved
            .drafts
            .iter()
            .any(|(owner, draft)| owner == &selected && draft.text == text)
    );
    assert_eq!(
        hidden, first,
        "a session edit cannot prepare the hidden Chat"
    );
    assert!(
        !hidden_exists,
        "no directory was created by the session edit"
    );
    assert_eq!(
        after,
        [chat.directory(), chat.directory()],
        "visible Chat can prepare again"
    );
    assert!(
        folder.is_dir(),
        "the visible request prepared the same folder"
    );
}

#[gpui_kit::test]
fn editing_selected_session_does_not_prepare_named_chat(cx: &mut TestAppContext) {
    exercise_chat_preparation(cx, false);
}

#[gpui_kit::test]
fn editing_selected_session_does_not_retry_failed_chat(cx: &mut TestAppContext) {
    exercise_chat_preparation(cx, true);
}
