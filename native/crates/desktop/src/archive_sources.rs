//! The host reads used only for displaying Archive. They never register a
//! directory or change where an ordinary session opens.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use gpui_kit::{Context, Task, Window};
use openchamber_native_core::archive_page::{ArchivedWorktree, SpaceArchiveList};
use openchamber_native_core::ids::RuntimeId;
use openchamber_native_core::ownership::{OpenCodeProject, OwnerResolver, OwnershipInputs};
use openchamber_native_core::path;
use openchamber_native_core::session::SessionRecord;
use openchamber_native_core::session_actions::restorable_on_its_own;
use openchamber_native_transport::error::TransportError;
use tokio::sync::Semaphore;

use crate::network::NetworkTask;
use crate::session_admission::directory_admitted;
use crate::workspace::Workspace;

#[derive(Default)]
pub(crate) struct ArchiveSources {
    pub(crate) spaces: HashMap<String, String>,
    pub(crate) worktrees: HashMap<String, Vec<ArchivedWorktree>>,
    pub(crate) missing: HashSet<String>,
    projects: Vec<OpenCodeProject>,
    spaces_complete: bool,
    reads: Vec<Task<()>>,
    revision: u64,
    probe: Option<Task<()>>,
    probed_paths: Option<BTreeSet<String>>,
}

enum ArchiveUpdate {
    Spaces(SpaceArchiveList),
    Projects(Vec<OpenCodeProject>),
    Worktrees(String, Vec<ArchivedWorktree>),
}

impl Workspace {
    pub(crate) fn archive_owners(&self) -> OwnerResolver {
        OwnerResolver::for_archive(&OwnershipInputs {
            projects: &self.topology.projects,
            worktrees: &self.topology.worktrees,
            authoritative_projects: &self.session_management.archive_sources.projects,
            ..OwnershipInputs::default()
        })
    }

    /// A display owner (including a removed worktree) grants no write access.
    /// Use the session's actual folder, ordinary admission and a complete
    /// space listing before offering or dispatching an Archive row action.
    pub(crate) fn archive_action_directory(&self, session: &SessionRecord) -> bool {
        let sources = &self.session_management.archive_sources;
        sources.spaces_complete
            && path::normalize_optional(session.directory.as_deref()).is_some_and(|directory| {
                directory_admitted(&self.topology, &directory)
                    && !sources.spaces.contains_key(&directory)
            })
    }

    fn archive_read_current(&self, runtime: &RuntimeId, generation: u64, revision: u64) -> bool {
        self.archive_open
            && self.runtime == *runtime
            && self.session_management.archive_sources.revision == revision
            && self
                .connection
                .as_ref()
                .is_some_and(|c| c.generation == generation && c.client.is_some())
    }

    /// Reread on opening, and when the visible page's topology refreshes.
    /// A failed source retains its last answer on this runtime only.
    pub(crate) fn refresh_archive_sources(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.archive_open {
            return;
        }
        let Some(connection) = &self.connection else {
            return;
        };
        let Some(client) = connection.client.clone() else {
            return;
        };
        let runtime = self.runtime.clone();
        let generation = connection.generation;
        let roots: BTreeSet<_> = self
            .topology
            .projects
            .iter()
            .map(|p| p.path.clone())
            .collect();
        let sources = &mut self.session_management.archive_sources;
        sources.spaces_complete = false;
        sources.worktrees.retain(|root, _| roots.contains(root));
        sources.revision = sources.revision.wrapping_add(1);
        let revision = sources.revision;
        sources.reads.clear();
        sources.probed_paths = None;
        let mut reads: Vec<NetworkTask<Result<ArchiveUpdate, TransportError>>> = Vec::new();
        let spaces = client.clone();
        reads.push(
            connection
                .network
                .run(async move { spaces.space_archives().await.map(ArchiveUpdate::Spaces) }),
        );
        let projects = client.clone();
        reads.push(connection.network.run(async move {
            projects
                .opencode_projects()
                .await
                .map(ArchiveUpdate::Projects)
        }));
        let slots = Arc::new(Semaphore::new(4));
        for root in roots {
            let client = client.clone();
            let slots = slots.clone();
            reads.push(connection.network.run(async move {
                let _permit = slots
                    .acquire()
                    .await
                    .expect("the archive reader owns its slots");
                let archives = client.worktree_archives(&root).await?;
                Ok(ArchiveUpdate::Worktrees(root, archives))
            }));
        }
        for read in reads {
            let runtime = runtime.clone();
            sources
                .reads
                .push(cx.spawn_in(window, async move |this, cx| {
                    let Some(result) = read.await else { return };
                    let _ = this.update_in(cx, |this, window, cx| {
                        if !this.archive_read_current(&runtime, generation, revision) {
                            return;
                        }
                        let sources = &mut this.session_management.archive_sources;
                        match result {
                            Ok(ArchiveUpdate::Spaces(list)) => {
                                sources.spaces_complete = list.complete;
                                list.apply(&mut sources.spaces);
                                this.probe_archive_directories(window, cx);
                            }
                            Ok(ArchiveUpdate::Projects(projects)) => {
                                sources.projects = projects;
                                this.probe_archive_directories(window, cx);
                            }
                            Ok(ArchiveUpdate::Worktrees(root, archives)) => {
                                if this.topology.projects.iter().any(|p| p.path == root) {
                                    sources.worktrees.insert(root, archives);
                                }
                            }
                            Err(error) => {
                                tracing::warn!(%error, "an Archive source could not be read");
                                return;
                            }
                        }
                        this.session_management.archive.invalidate();
                        cx.notify();
                    });
                }));
        }
        self.session_management.archive.invalidate();
        self.probe_archive_directories(window, cx);
    }

    /// Stat only unadmitted folders with a display owner. A present folder
    /// or an unknown result cannot use the removed-worktree exception.
    pub(crate) fn probe_archive_directories(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.archive_open {
            return;
        }
        let Some(connection) = &self.connection else {
            return;
        };
        let Some(client) = connection.client.clone() else {
            return;
        };
        let runtime = self.runtime.clone();
        let generation = connection.generation;
        let mut owners = self.archive_owners();
        let mut paths = BTreeSet::new();
        for session in self.sessions.archived() {
            if let Some(path) = session.resolved_directory()
                && restorable_on_its_own(&self.sessions, session)
                && !directory_admitted(&self.topology, &path)
                && !self
                    .session_management
                    .archive_sources
                    .spaces
                    .contains_key(&path)
                && !path.split('/').any(|part| matches!(part, "." | ".."))
                && session.opencode_project_id().is_some()
                && owners.owner_of_session(session).is_some()
            {
                paths.insert(path);
            }
        }
        let sources = &mut self.session_management.archive_sources;
        if sources.probed_paths.as_ref() == Some(&paths) {
            return;
        }
        sources.missing.retain(|path| paths.contains(path));
        let requested: Vec<_> = paths.iter().cloned().collect();
        let revision = sources.revision;
        sources.probed_paths = Some(paths.clone());
        sources.probe = None;
        if requested.is_empty() {
            return;
        }
        let read = connection.network.run(async move {
            let mut updates = Vec::new();
            for batch in requested.chunks(200) {
                match client.missing_directories(batch).await {
                    Ok(missing) => updates.extend(
                        batch
                            .iter()
                            .map(|path| (path.clone(), missing.contains(path))),
                    ),
                    Err(error) => {
                        tracing::warn!(%error, "archive directory availability is unknown")
                    }
                }
            }
            updates
        });
        sources.probe = Some(cx.spawn_in(window, async move |this, cx| {
            if let Some(updates) = read.await {
                let _ = this.update_in(cx, |this, _, cx| {
                    if this.archive_read_current(&runtime, generation, revision)
                        && this
                            .session_management
                            .archive_sources
                            .probed_paths
                            .as_ref()
                            == Some(&paths)
                    {
                        let missing = &mut this.session_management.archive_sources.missing;
                        for (path, absent) in updates {
                            if absent {
                                missing.insert(path);
                            } else {
                                missing.remove(&path);
                            }
                        }
                        this.session_management.archive.invalidate();
                        cx.notify();
                    }
                });
            }
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::{Connection, ServerConfig};
    use crate::workspace_tests::open;
    use gpui_kit::{AppContext, TestAppContext};
    use openchamber_native_transport::{
        client::ServerClient, credential::Credential, endpoint::Endpoint,
    };

    #[gpui_kit::test]
    fn only_the_open_pages_current_client_and_read_can_apply(cx: &mut TestAppContext) {
        let (window, workspace) = open(cx);
        cx.update_window(window, |_, _, cx| {
            workspace.update(cx, |state, _| {
                let endpoint = Endpoint::parse("http://127.0.0.1:1").expect("fixture endpoint");
                let mut connection =
                    Connection::new(ServerConfig::for_endpoint(endpoint.clone())).expect("network");
                connection.client =
                    Some(ServerClient::new(endpoint, Credential::None).expect("client"));
                connection.generation = 5;
                state.connection = Some(connection);
                state.archive_open = true;
                let sources = &mut state.session_management.archive_sources;
                sources.revision = 8;
                sources
                    .spaces
                    .insert("/archive/one".into(), "Dispatch desk".into());
                let runtime = state.runtime.clone();
                assert!(state.archive_read_current(&runtime, 5, 8));
                assert!(!state.archive_read_current(&RuntimeId::from("other"), 5, 8));
                assert!(!state.archive_read_current(&runtime, 4, 8));
                assert!(!state.archive_read_current(&runtime, 5, 7));
                state.archive_open = false;
                assert!(!state.archive_read_current(&runtime, 5, 8));
                state.session_management.switch_runtime();
                assert!(state.session_management.archive_sources.spaces.is_empty());
            })
        })
        .expect("test window");
    }
}
