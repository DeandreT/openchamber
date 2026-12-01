//! Read-side sources for Archive. Project identities come from OpenCode's
//! global registry. Space names, Git membership and path availability are
//! OpenChamber reads on the same authenticated client.

use std::collections::{HashMap, HashSet};

use openchamber_native_core::archive_page::{ArchivedWorktree, SpaceArchiveList};
use openchamber_native_core::ownership::OpenCodeProject;
use openchamber_native_core::path;
use reqwest::Method;
use serde::Deserialize;
use serde_json::json;

use crate::client::{ServerClient, read_json};
use crate::error::TransportError;

#[derive(Deserialize)]
struct Project {
    id: String,
    canonical: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Space {
    space_id: String,
    directory: String,
    name: String,
}

#[derive(Deserialize)]
struct SpaceList {
    archives: Vec<Space>,
    #[serde(default = "complete")]
    complete: bool,
}

fn complete() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Worktree {
    id: String,
    title: String,
    branch: String,
    path: String,
    archived_at: i64,
    session_ids: Vec<String>,
}

#[derive(Deserialize)]
struct WorktreeList {
    archives: Vec<Worktree>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectoryStat {
    path: String,
    is_directory: bool,
    reason: Option<String>,
}

#[derive(Deserialize)]
struct DirectoryStats {
    results: Vec<DirectoryStat>,
}

impl ServerClient {
    /// OpenCode's IDs and canonical roots, distinct from configured project IDs.
    pub async fn opencode_projects(&self) -> Result<Vec<OpenCodeProject>, TransportError> {
        let projects: Vec<Project> = self
            .get_json(self.endpoint().url("api/project"), None)
            .await?;
        Ok(projects
            .into_iter()
            .map(|p| OpenCodeProject {
                id: p.id.into(),
                worktree: path::normalize(&p.canonical),
            })
            .collect())
    }

    pub async fn space_archives(&self) -> Result<SpaceArchiveList, TransportError> {
        let listing: SpaceList = self
            .get_json(self.endpoint().url("api/openchamber/spaces/archives"), None)
            .await?;
        let mut by_directory = HashMap::new();
        for space in listing.archives {
            if space.space_id.len() != 12
                || !space
                    .space_id
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                return Err(TransportError::Malformed(
                    "invalid space archive identity".into(),
                ));
            }
            let directory = path::normalize(&space.directory).ok_or_else(|| {
                TransportError::Malformed("invalid space archive directory".into())
            })?;
            by_directory.insert(directory, space.name);
        }
        Ok(SpaceArchiveList {
            by_directory,
            complete: listing.complete,
        })
    }

    pub async fn worktree_archives(
        &self,
        root: &str,
    ) -> Result<Vec<ArchivedWorktree>, TransportError> {
        let mut url = self.endpoint().url("api/git/worktrees/archives");
        url.query_pairs_mut().append_pair("directory", root);
        let listing: WorktreeList = self.get_json(url, None).await?;
        listing
            .archives
            .into_iter()
            .map(|tree| {
                if tree.id.is_empty() || tree.path.is_empty() {
                    return Err(TransportError::Malformed("invalid worktree archive".into()));
                }
                let label = if !tree.title.is_empty() {
                    tree.title
                } else if !tree.branch.is_empty() {
                    tree.branch.clone()
                } else {
                    tree.path
                        .rsplit('/')
                        .find(|p| !p.is_empty())
                        .unwrap_or(&tree.path)
                        .to_owned()
                };
                Ok(ArchivedWorktree {
                    id: tree.id,
                    label,
                    branch: tree.branch,
                    archived_at: tree.archived_at,
                    session_ids: tree.session_ids.into_iter().map(Into::into).collect(),
                })
            })
            .collect()
    }

    /// One batch of up to 200 paths. A denied, missing or unknown answer
    /// cannot establish absence. Only the host's explicit reasons can.
    pub async fn missing_directories(
        &self,
        paths: &[String],
    ) -> Result<HashSet<String>, TransportError> {
        let response = self
            .authorized(Method::POST, self.endpoint().url("api/fs/directory-stats"))
            .json(&json!({ "paths": paths }))
            .send()
            .await
            .map_err(TransportError::from_request)?;
        let stats: DirectoryStats = read_json(response).await?;
        let requested: HashSet<_> = paths.iter().map(String::as_str).collect();
        Ok(stats
            .results
            .into_iter()
            .filter(|entry| {
                requested.contains(entry.path.as_str())
                    && !entry.is_directory
                    && matches!(entry.reason.as_deref(), Some("not-found" | "not-directory"))
            })
            .map(|entry| entry.path)
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_server::serve;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    #[tokio::test]
    async fn partial_failure_repair_and_removal_use_only_this_clients_confirmed_spaces() {
        let space = |id: &str, name: &str| json!({"spaceId": id, "name": name, "directory": format!("/archive/{id}")});
        let first = space("111111111111", "Dispatch desk");
        let second = space("222222222222", "Packing desk");
        let renamed = space("222222222222", "Packing records");
        let repaired = space("111111111111", "Dispatch records");
        let replies = Mutex::new(VecDeque::from([
            (200, json!({"archives": [first, second]})),
            (200, json!({"archives": [renamed], "complete": false})),
            (503, json!({"code": "space_archives_unavailable"})),
            (200, json!({"archives": [repaired], "complete": false})),
            (
                200,
                json!({"archives": [repaired, renamed], "complete": true}),
            ),
            (200, json!({"archives": [renamed]})),
            (200, json!({"archives": []})),
        ]));
        let (client, _) = serve(Box::new(move |r| {
            assert_eq!(
                (r.method.as_str(), r.path.as_str()),
                ("GET", "/api/openchamber/spaces/archives")
            );
            replies
                .lock()
                .expect("fixture")
                .pop_front()
                .expect("expected read")
        }))
        .await;
        let mut spaces = HashMap::new();
        let mut fresh = HashMap::new();
        for (step, count) in [2, 2, 2, 2, 2, 1, 0].into_iter().enumerate() {
            match client.space_archives().await {
                Ok(list) => {
                    if step > 0 {
                        list.clone().apply(&mut fresh);
                    }
                    list.apply(&mut spaces);
                }
                Err(TransportError::Http { status: 503 }) => assert_eq!(step, 2),
                other => panic!("unexpected read: {other:?}"),
            }
            assert_eq!(spaces.len(), count);
            if (1..=2).contains(&step) {
                assert_eq!(spaces["/archive/111111111111"], "Dispatch desk");
                assert_eq!(spaces["/archive/222222222222"], "Packing records");
                assert_eq!(
                    fresh,
                    HashMap::from([("/archive/222222222222".into(), "Packing records".into())])
                );
            }
            if (3..=4).contains(&step) {
                assert_eq!(spaces["/archive/111111111111"], "Dispatch records");
                assert_eq!(spaces, fresh);
            }
        }
    }

    #[tokio::test]
    async fn only_confirmed_absence_of_requested_directories_counts() {
        let paths = ["/gone", "/file", "/live", "/unknown", "/unanswered"];
        let (client, _) = serve(Box::new(move |r| {
            assert_eq!(
                (r.method.as_str(), r.path.as_str()),
                ("POST", "/api/fs/directory-stats")
            );
            assert_eq!(r.body, json!({"paths": paths}));
            (
                200,
                json!({"results": [
                    {"path": "/gone", "isDirectory": false, "reason": "not-found"},
                    {"path": "/file", "isDirectory": false, "reason": "not-directory"},
                    {"path": "/live", "isDirectory": true},
                    {"path": "/unknown", "isDirectory": false, "reason": "access-denied"},
                    {"path": "/unrequested", "isDirectory": false, "reason": "not-found"}
                ]}),
            )
        }))
        .await;
        let missing = client
            .missing_directories(&paths.map(str::to_owned))
            .await
            .expect("stat response");
        assert_eq!(missing, HashSet::from(["/gone".into(), "/file".into()]));
    }
}
