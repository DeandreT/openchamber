use std::collections::HashMap;
use std::process::Command;

use openchamber_native_core::chat_draft::DraftDestination;

use super::*;
use crate::ui_memory::UiMemory;

const REOPEN: &str = "OPENCHAMBER_TEST_REOPEN_CHAT_FOLDER";
const CONTINUED: &str = "Typing after discard";

fn read_drafts(journal: &Path) -> HashMap<DraftKey, String> {
    let (_lock, snapshot) =
        MutationJournal::open(journal).expect("closed writer released the journal");
    let LoadedJournal::Present(snapshot) = snapshot else {
        panic!("expected a saved journal");
    };
    snapshot
        .drafts
        .into_iter()
        .map(|(key, draft)| (key, draft.text))
        .collect()
}

fn reopen(cx: &mut TestAppContext, port: u16, expected: &str) {
    let profile = std::env::current_dir()
        .expect("fixture directory")
        .join("profile");
    let endpoint = Endpoint::parse(&format!("http://127.0.0.1:{port}")).expect("fixture endpoint");
    let key = tests::key(endpoint.as_str(), "ses_existing");
    let memory = UiMemory::load(&profile);
    assert_eq!(
        memory.draft_destination(key.runtime.as_str()),
        Some(DraftDestination::Chat)
    );
    cx.update(|cx| cx.set_global(memory));
    let (window, workspace) =
        open_profile(cx, &endpoint, profile.join("drafts-and-sends.json"), &key);
    ready(cx, &workspace);
    cx.update_window(window, |_, window, cx| {
        workspace.update(cx, |state, cx| {
            state.chat_roots_read(false, window, cx);
            state.retry_failed_chat_roots(window, cx);
        })
    })
    .expect("reopened workspace");
    wait(cx, |cx| {
        cx.read(|cx| workspace.read(cx).session_admission.roots_ready)
    });
    cx.update_window(window, |_, window, cx| {
        workspace.update(cx, |state, cx| {
            state.open_new_session(NewSession::Plain, window, cx);
            assert_eq!(state.draft_previews.len(), 4);
            for (key, draft) in state.drafts.iter() {
                assert_eq!(
                    state.draft_previews.get(key).map(|label| label.as_ref()),
                    Some(draft.text.as_str())
                );
            }
            assert_eq!(
                state
                    .composer_key
                    .as_ref()
                    .expect("restored Chat")
                    .directory(),
                expected
            );
            assert_eq!(state.composer.read(cx).value().as_ref(), CONTINUED);
        })
    })
    .expect("restored composer");
    wait(cx, |cx| {
        cx.read(|cx| workspace.read(cx).chat_prepared_directory().as_deref() == Some(expected))
    });
    close(cx, window, &workspace);
}

#[gpui_kit::test]
fn fresh_process_restores_only_the_remaining_drafts(cx: &mut TestAppContext) {
    if let Ok(input) = std::env::var(REOPEN) {
        let (port, expected): (u16, String) =
            serde_json::from_str(&input).expect("reopen arguments");
        reopen(cx, port, &expected);
        return;
    }
    let fixture = Fixture::new();
    let journal = fixture.journal();
    cx.update(|cx| cx.set_global(UiMemory::load(journal.parent().expect("profile"))));
    let (server, _) = creation_server(journal.clone(), Outcome::Success, false);
    let mut chat = Chat::start(cx, &fixture, &server);
    chat.prepared(cx);
    let moved = chat.key.clone();
    let first_marker = chat.mark();
    let (project, second) = chat.update(cx, |state, window, cx| {
        // Only typing should request the next folder, not the MCP status panel.
        state.work_status_open = false;
        state.work_status_overlay = false;
        state.move_draft_to("/project", window, cx);
        let project = state.composer_key.clone().expect("project owner");
        state.open_new_session(NewSession::Chat, window, cx);
        (project, state.chat_draft_key().expect("second Chat"))
    });
    assert_ne!(second, moved);
    type_in_composer(cx, chat.window, "Discard this");
    chat.key = second;
    chat.prepared(cx);
    let second_marker = chat.mark();
    let replacement = chat.update(cx, |state, window, cx| {
        state.discard_draft(&chat.key, window, cx);
        let next = state
            .composer_key
            .clone()
            .expect("empty Chat accepts new typing");
        assert_ne!(next, chat.key);
        assert_ne!(next, moved);
        assert!(state.composer.read(cx).value().is_empty());
        next
    });
    cx.update_window(chat.window, |_, window, cx| window.render_frame(cx))
        .expect("render empty Chat");
    chat.settled(cx);
    assert!(!Path::new(replacement.directory()).exists());
    let before_typing = server.requests.lock().expect("requests").len();
    type_in_composer(cx, chat.window, CONTINUED);
    wait(cx, |cx| {
        cx.read(|cx| {
            chat.workspace.read(cx).chat_prepared_directory().as_deref()
                == Some(replacement.directory())
        })
    });
    {
        let requests = server.requests.lock().expect("requests");
        let directories: Vec<_> = requests[before_typing..]
            .iter()
            .filter(|request| request.method == "POST" && request.path == "/api/fs/mkdir")
            .map(|request| {
                serde_json::from_slice::<Value>(&request.body).expect("mkdir")["path"].clone()
            })
            .collect();
        assert_eq!(directories, [json!(replacement.directory())]);
    }
    close(cx, chat.window, &chat.workspace);
    let expected = HashMap::from([
        (chat.neighbors[0].clone(), "Neighbor caption".to_owned()),
        (chat.neighbors[1].clone(), "Neighbor caption".to_owned()),
        (project, TEXT.to_owned()),
        (replacement.clone(), CONTINUED.to_owned()),
    ]);
    drop(chat);
    cx.run_until_parked();
    assert_eq!(read_drafts(&journal), expected);

    let count = server.requests.lock().expect("requests").len();
    let input = (
        server.endpoint.url("").port().expect("fixture port"),
        replacement.directory(),
    );
    let test = "recovery_tests::creation_tests::chat_folder_tests::reopen::fresh_process_restores_only_the_remaining_drafts";
    let output = Command::new(std::env::current_exe().expect("test executable"))
        .args(["--exact", test, "--nocapture"])
        .current_dir(&fixture.0)
        .env(
            REOPEN,
            serde_json::to_string(&input).expect("reopen arguments"),
        )
        .output()
        .expect("launch fresh workspace process");
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let requests = server.requests.lock().expect("requests");
    let reopened = &requests[count..];
    assert!(
        reopened
            .iter()
            .any(|r| r.method == "GET" && r.path == "/api/fs/home")
    );
    let directories: Vec<_> = reopened
        .iter()
        .filter(|r| r.path == "/api/fs/mkdir")
        .map(|r| serde_json::from_slice::<Value>(&r.body).expect("mkdir body")["path"].clone())
        .collect();
    assert_eq!(directories, [json!(replacement.directory())]);
    drop(requests);
    assert!(delete_requests(&server).is_empty());
    assert_eq!(read_drafts(&journal), expected);
    assert_eq!(fs::read(first_marker).expect("retargeted folder"), MARK);
    assert_eq!(fs::read(second_marker).expect("discarded folder"), MARK);
}
