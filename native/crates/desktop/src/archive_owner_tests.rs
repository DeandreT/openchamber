use super::*;
use crate::connection::{Connection, ServerConfig};
use crate::scheduled_tasks_tests::{Scripted, wait};
use crate::workspace_tests::open;
use gpui_kit::TestAppContext;
use openchamber_native_core::ownership::configured_projects;
use openchamber_native_core::session::SessionProjectMetadata;
use openchamber_native_core::session_index::SessionIndex;
use serde_json::json;

const ATLAS: &str = "/Atlas";
const BIRCH: &str = "/Birch";
const SPACE: &str = "/archive/111111111111";

fn ids(rows: &[ListedRow]) -> Vec<&str> {
    rows.iter().map(|row| row.id.as_str()).collect()
}

#[gpui_kit::test]
fn archive_reads_group_only_ref_members_and_search_the_selected_group(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let (window, workspace) = open(cx);
    let server = Scripted::new(
        |request| match (request.method.as_str(), request.path.as_str()) {
            ("GET", "/api/project") => (200, json!([{"id":"atlas-id","canonical":ATLAS}])),
            ("GET", "/api/openchamber/spaces/archives") => (
                200,
                json!({"archives":[
                    {"spaceId":"111111111111","directory":SPACE,"name":"Dispatch desk"}
                ]}),
            ),
            ("GET", "/api/git/worktrees/archives") if request.query == "directory=%2FAtlas" => (
                200,
                json!({"archives":[
                    {"id":"one","path":"/gone","branch":"topic/parcel","title":"Dispatch handoff",
                     "archivedAt":7,"sessionIds":["member","active"]}
                ]}),
            ),
            ("GET", "/api/git/worktrees/archives") => (500, json!({})),
            ("POST", "/api/fs/directory-stats") => {
                assert_eq!(request.body, json!({"paths":["/gone"]}));
                (
                    200,
                    json!({"results":[{"path":"/gone","isDirectory":false,"reason":"not-found"}]}),
                )
            }
            _ => (404, json!({})),
        },
    );
    cx.update_window(window, |_, window, cx| {
        workspace.update(cx, |state, cx| {
            state.topology = Default::default();
            state.topology.projects = configured_projects([ATLAS, BIRCH], None);
            let mut records = Vec::new();
            for (id, directory, project) in [
                ("ordinary", ATLAS, "atlas-id"),
                ("member", "/gone", "atlas-id"),
                ("neighbor", "/gone", "atlas-id"),
                ("second", BIRCH, "birch-id"),
                ("space-one", SPACE, "other"),
                ("space-two", SPACE, "other"),
                ("active", ATLAS, "atlas-id"),
                ("unknown", "/gone", "unknown-id"),
            ] {
                let mut s = SessionRecord::new(id, directory);
                s.title = format!("Parcel {id}");
                s.time.archived = (id != "active").then_some(records.len() as i64 + 1);
                s.project_id = Some(project.into());
                if id == "unknown" {
                    s.project = Some(SessionProjectMetadata {
                        id: s.project_id.clone(),
                        worktree: Some(ATLAS.to_owned()),
                    });
                }
                records.push(s);
            }
            state.sessions = SessionIndex::new();
            let ticket = state.sessions.begin_load();
            state.sessions.complete_load(ticket, records);
            let mut connection =
                Connection::new(ServerConfig::for_endpoint(server.endpoint.clone()))
                    .expect("network");
            connection.client = Some(server.client());
            state.connection = Some(connection);
            state.toggle_archive_page(window, cx);
        })
    })
    .expect("open window");
    wait(cx, |cx| {
        cx.read(|cx| {
            let state = workspace.read(cx);
            state.archive_listing().total == 6
                && state
                    .session_management
                    .archive_sources
                    .worktrees
                    .contains_key(ATLAS)
        })
    });
    cx.update_window(window, |_, _, cx| {
        workspace.update(cx, |state, _| {
            let project = |path: &str| Some((BucketKind::Project, path.to_owned()));
            let all = state.archive_listing();
            assert_eq!(
                ids(&all.rows),
                [
                    "space-two",
                    "space-one",
                    "second",
                    "neighbor",
                    "member",
                    "ordinary"
                ]
            );
            assert!(all.worktrees.is_empty());
            assert_eq!(
                all.buckets.iter().map(|b| b.count).collect::<Vec<_>>(),
                [3, 1, 2]
            );
            assert!(
                all.rows
                    .iter()
                    .filter(|r| r.writable)
                    .map(|r| r.id.as_str())
                    .eq(["second", "ordinary"])
            );
            state.session_management.archive.set_bucket(project(ATLAS));
            let atlas = state.archive_listing();
            assert_eq!(ids(&atlas.rows), ["neighbor", "ordinary"]);
            assert_eq!(atlas.worktrees.len(), 1);
            assert_eq!(ids(&atlas.worktrees[0].rows), ["member"]);
            state
                .session_management
                .archive
                .set_bucket(Some((BucketKind::Space, SPACE.into())));
            assert_eq!(
                ids(&state.archive_listing().rows),
                ["space-two", "space-one"]
            );
            state.session_management.archive.set_bucket(project(BIRCH));
            state.session_management.archive.set_query("parcel".into());
            let search = state.archive_listing();
            assert!(search.chosen.is_none() && search.worktrees.is_empty());
            assert_eq!(search.rows.len(), 6);
            state.session_management.archive.set_bucket(project(ATLAS));
            assert_eq!(state.archive_listing().rows.len(), 3);
            state.session_management.archive.set_bucket(project(BIRCH));
            assert_eq!(ids(&state.archive_listing().rows), ["second"]);

            let confirm = RemovalConfirm {
                runtime: state.runtime.clone(),
                targets: vec!["ordinary".into()],
                title: "ordinary".into(),
                origin: RemovalOrigin::ArchivePage,
                hard_delete: true,
            };
            assert!(state.removal_allowed_from_archive(&confirm));
            state.topology.projects.retain(|p| p.path == BIRCH);
            assert!(!state.removal_allowed_from_archive(&confirm));
        })
    })
    .expect("open window");
}
