//! Replays the official client's recorded requests and projections.
//!
//! `tests/fixtures/transport.json` comes from
//! `packages/ui/src/lib/native/transportFixtures.ts`
//! (`bun run native:transport-fixtures`); its own test fails when stale.

use std::collections::BTreeMap;

use openchamber_native_core::ids::{MessageId, SessionId};
use openchamber_native_core::send_config::{AgentMode, ModelChoice};
use openchamber_native_core::session::{LiveStatus, SessionKind, SessionRecord};
use openchamber_native_core::session_index::SessionIndex;
use openchamber_native_core::transcript::{
    CompactionStatus, Message, Part, PartContent, PartTime, Role, StepOutcome, TokenUsage,
    ToolStatus, Transcript, TranscriptChange, TranscriptEvent,
};
use openchamber_native_core::turn_stats::{format_rate, latest_completed_turn};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::client::{MessagePage, ServerClient, encode_directory, message_page};
use crate::credential::Credential;
use crate::endpoint::Endpoint;
use crate::event::{self, ServerEvent};
use crate::identity::{PART_SHELLS_CAPABILITY, ServerIdentity};
use crate::{catalog, projection, wire};

const FIXTURE: &str = include_str!("../tests/fixtures/transport.json");
const SESSIONS: &str = include_str!("../tests/fixtures/wire/sessions.json");
const MESSAGES_RECORDED: &str = include_str!("../tests/fixtures/wire/messages-recorded.json");
const MESSAGES_LONG: &str = include_str!("../tests/fixtures/wire/messages-long.json");
const MESSAGES_TOOLS: &str = include_str!("../tests/fixtures/wire/messages-tools.json");
const MESSAGES_TOOLS_SHELLED: &str =
    include_str!("../tests/fixtures/wire/messages-tools-shelled.json");
const MESSAGE_TOOLS_SINGLE: &str = include_str!("../tests/fixtures/wire/message-tools-single.json");
const FRAMES_RECORDED: &str = include_str!("../tests/fixtures/wire/frames-recorded.json");
const FRAMES_TOOLS: &str = include_str!("../tests/fixtures/wire/frames-tools.json");
const AGENTS: &str = include_str!("../tests/fixtures/wire/agents.json");
const MODELS: &str = include_str!("../tests/fixtures/wire/models.json");
const MODEL_DEFAULT: &str = include_str!("../tests/fixtures/wire/model-default.json");
const PROVIDERS: &str = include_str!("../tests/fixtures/wire/providers.json");
const CONFIG: &str = include_str!("../tests/fixtures/wire/config.json");
const MCP: &str = include_str!("../tests/fixtures/wire/mcp.json");
const RECORDED_SESSION: &str = "ses_e9b49c443ffefXcWWPhCOga6nH";
const TOOLS_SESSION: &str = "ses_e9b3bfe12ffeMuiZLLg25eNcms";
const TOOLS_MESSAGE: &str = "msg_164c422cf001JfI01Q6WJWl0lr";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    base_url: String,
    scoped_directory: String,
    requests: Vec<RecordedRequest>,
    sessions: Vec<Value>,
    next_cursor: Option<String>,
    messages: BTreeMap<String, MessageFixture>,
    whole_message: Value,
    session_events: BTreeMap<String, Vec<Value>>,
    catalog: CatalogFixture,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogFixture {
    agents: Vec<Value>,
    models: Vec<Value>,
    providers: Vec<Value>,
    default_model: Value,
    opencode_defaults: Value,
    mcp_connected: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedRequest {
    name: String,
    method: String,
    path: String,
    query: Vec<(String, String)>,
    directory_header: Option<String>,
    part_shells_header: Option<String>,
}

#[derive(Deserialize)]
struct MessageFixture {
    limit: usize,
    /// Newest first, as the server lists them.
    items: Vec<Value>,
    older: Option<String>,
}

fn fixture() -> Fixture {
    serde_json::from_str(FIXTURE).expect("the transport fixture is valid JSON")
}

fn request<'fixture>(fixture: &'fixture Fixture, name: &str) -> &'fixture RecordedRequest {
    fixture
        .requests
        .iter()
        .find(|request| request.name == name)
        .unwrap_or_else(|| panic!("the fixture records the {name} request"))
}

fn sorted_query(url: &reqwest::Url) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    pairs.sort();
    pairs
}

fn normalize_session(session: &SessionRecord) -> Value {
    json!({
        "id": session.id.as_str(),
        "parentId": session.parent_id.as_ref().map(SessionId::as_str),
        "directory": session.directory,
        "title": session.title,
        "created": session.time.created,
        "updated": session.time.updated,
        "idle": session.time.idle,
        "archived": session.time.archived,
        "pinned": session.overlay.pinned_at.is_some(),
        "inWork": session.overlay.in_work,
        "btw": session.is_btw(),
        "model": session.model.as_ref().map(normalize_model),
        "agent": session.agent,
    })
}

fn normalize_model(model: &ModelChoice) -> Value {
    json!({
        "providerId": model.provider_id,
        "modelId": model.model_id,
        "variant": model.variant,
    })
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::Synthetic => "synthetic",
        Role::System => "system",
        Role::Skill => "skill",
        Role::Shell => "shell",
        Role::Compaction => "compaction",
        Role::AgentSwitched => "agent-switched",
        Role::ModelSwitched => "model-switched",
        Role::LocationSwitched => "location-switched",
        Role::Idle => "idle",
    }
}

fn normalize_message(message: &Message) -> Value {
    let parts: Vec<Value> = message
        .parts
        .iter()
        .map(|part| match &part.content {
            PartContent::Text { text } => {
                json!({"id": part.id.as_str(), "type": "text", "text": text, "time": part_time(part)})
            }
            PartContent::Reasoning { text } => {
                json!({"id": part.id.as_str(), "type": "reasoning", "text": text, "time": part_time(part)})
            }
            PartContent::Tool {
                tool,
                status,
                output,
                elided,
                ..
            } => json!({
                "id": part.id.as_str(),
                "type": "tool",
                "tool": tool,
                "status": match status {
                    ToolStatus::Pending => "pending",
                    ToolStatus::Running => "running",
                    ToolStatus::Completed => "completed",
                    ToolStatus::Error => "error",
                },
                "output": output,
                "elided": elided,
                "time": part_time(part),
            }),
            PartContent::File { filename, mime, .. } => {
                json!({"id": part.id.as_str(), "type": "file", "filename": filename, "mime": mime})
            }
            PartContent::Agent { name } => {
                json!({"id": part.id.as_str(), "type": "agent", "name": name})
            }
            PartContent::Unsupported { kind } => json!({"id": part.id.as_str(), "type": kind}),
        })
        .collect();
    json!({
        "id": message.info.id.as_str(),
        "role": role_name(message.info.role),
        "created": message.info.created,
        "completed": message.info.completed,
        "assistant": message.info.assistant.as_ref().map(|facts| json!({
            "agent": facts.agent,
            "model": facts.model.as_ref().map(normalize_model),
            "finish": facts.outcome.finish,
            "error": facts.outcome.error,
            "cost": facts.outcome.cost.map(|cost| (cost.dollars() * 1e9).round() as u64),
            "tokens": facts.outcome.tokens.map(|tokens| json!({
                "input": tokens.input,
                "output": tokens.output,
                "reasoning": tokens.reasoning,
                "cacheRead": tokens.cache_read,
                "cacheWrite": tokens.cache_write,
            })),
        })),
        "compaction": message.info.compaction.map(|status| match status {
            CompactionStatus::Running => "running",
            CompactionStatus::Completed => "completed",
            CompactionStatus::Failed => "failed",
        }),
        "parts": parts,
    })
}

/// A recorded page as the client returns it: oldest first.
fn project_page(raw: &str, limit: usize) -> MessagePage {
    let page: wire::Page<wire::MessageEnvelope> =
        serde_json::from_str(raw).expect("the recorded page is valid");
    message_page(page, limit).expect("recorded messages parse")
}

/// Ids and parts only: live events stamp event times, history its own.
fn part_time(part: &Part) -> Value {
    json!({"start": part.time.start, "end": part.time.end})
}

fn without_times(message: &Message) -> Value {
    let mut value = normalize_message(message);
    value["created"] = Value::Null;
    value["completed"] = Value::Null;
    if let Some(parts) = value["parts"].as_array_mut() {
        for part in parts {
            if let Some(part) = part.as_object_mut() {
                part.remove("time");
            }
        }
    }
    value
}

#[test]
fn requests_match_the_official_client() {
    let fixture = fixture();
    let client = ServerClient::new(
        Endpoint::parse(&fixture.base_url).expect("the fixture base URL is valid"),
        Credential::None,
    )
    .expect("a client builds");

    let first = request(&fixture, "global sessions page");
    let url = client.session_page_url(None);
    assert_eq!(first.method, "GET");
    assert_eq!(url.path(), first.path);
    assert_eq!(sorted_query(&url), first.query);
    assert_eq!(
        first.directory_header, None,
        "global reads name no directory"
    );

    let next = request(&fixture, "global sessions next page");
    let url = client.session_page_url(Some("CURSOR_FROM_PREVIOUS_PAGE"));
    assert_eq!(url.path(), next.path);
    assert_eq!(sorted_query(&url), next.query);

    let messages = request(&fixture, "latest messages");
    let url = client.messages_url(&SessionId::from(RECORDED_SESSION), 50);
    assert_eq!(url.path(), messages.path);
    assert_eq!(sorted_query(&url), messages.query);
    assert_eq!(
        messages.directory_header, None,
        "session routes resolve their own location"
    );

    let shelled = request(&fixture, "latest messages, shelled");
    let identity = ServerIdentity {
        openchamber_version: "2.4.0".to_owned(),
        runtime: "web".to_owned(),
        server_id: None,
        api_version: 1,
        capabilities: vec![PART_SHELLS_CAPABILITY.to_owned()],
    };
    let shells = client.clone().with_identity(&identity);
    let built = shells
        .latest_messages_request(&SessionId::from(TOOLS_SESSION), 50)
        .build()
        .expect("the request builds");
    assert_eq!(built.url().path(), shelled.path);
    assert_eq!(sorted_query(built.url()), shelled.query);
    assert_eq!(
        built
            .headers()
            .get("x-openchamber-part-shells")
            .and_then(|value| value.to_str().ok()),
        shelled.part_shells_header.as_deref()
    );
    assert!(built.headers().get("x-opencode-directory").is_none());
    let earlier = request(&fixture, "earlier messages, shelled");
    let built = shells
        .earlier_messages_request(
            &SessionId::from(TOOLS_SESSION),
            "CURSOR_FROM_PREVIOUS_PAGE",
            50,
        )
        .build()
        .expect("the older-page request builds");
    assert_eq!(built.url().path(), earlier.path);
    assert_eq!(sorted_query(built.url()), earlier.query);
    assert_eq!(
        built
            .headers()
            .get("x-openchamber-part-shells")
            .and_then(|value| value.to_str().ok()),
        earlier.part_shells_header.as_deref()
    );
    assert!(built.headers().get("x-opencode-directory").is_none());
    let plain = client
        .latest_messages_request(&SessionId::from(TOOLS_SESSION), 50)
        .build()
        .expect("the request builds");
    assert!(
        plain.headers().get("x-openchamber-part-shells").is_none(),
        "a server that does not announce shells is never asked for them"
    );

    let whole = request(&fixture, "whole message");
    let url = client.session_message_url(
        &SessionId::from(TOOLS_SESSION),
        &MessageId::from(TOOLS_MESSAGE),
    );
    assert_eq!(url.path(), whole.path);
    assert_eq!(sorted_query(&url), whole.query);
    assert_eq!(
        whole.part_shells_header, None,
        "a whole message is never shelled"
    );

    let scoped = request(&fixture, "directory sessions page");
    assert_eq!(
        Some(encode_directory(&fixture.scoped_directory)),
        scoped.directory_header,
        "directory headers are encoded as encodeURIComponent does"
    );
}

#[test]
fn sessions_project_as_the_ui_does() {
    let fixture = fixture();
    let page: wire::Page<wire::Session> =
        serde_json::from_str(SESSIONS).expect("the recorded page is valid");
    assert_eq!(page.cursor.next, fixture.next_cursor);
    let projected: Vec<Value> = page
        .data
        .into_iter()
        .map(projection::session)
        .map(|session| normalize_session(&session))
        .collect();
    assert_eq!(projected, fixture.sessions);
}

#[test]
fn created_and_observed_sessions_project_as_the_2_2_sdk() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("fixture");
    let sample: Value =
        serde_json::from_str(include_str!("../tests/fixtures/wire/session-created.json"))
            .expect("sample");
    let session: wire::Session =
        serde_json::from_value(sample["data"].clone()).expect("session wire");
    let projected = normalize_session(&projection::session(session));
    assert_eq!(projected, fixture["creation"]["created"]);
    assert_eq!(projected, fixture["creation"]["observed"]);
}

#[test]
fn messages_project_as_the_ui_does() {
    let fixture = fixture();
    for (name, raw) in [
        ("recorded", MESSAGES_RECORDED),
        ("long", MESSAGES_LONG),
        ("tools", MESSAGES_TOOLS),
        ("shelled", MESSAGES_TOOLS_SHELLED),
    ] {
        let expected = &fixture.messages[name];
        let page = project_page(raw, expected.limit);
        let projected: Vec<Value> = page.messages.iter().rev().map(normalize_message).collect();
        assert_eq!(projected, expected.items, "the {name} page diverged");
        assert_eq!(
            page.older, expected.older,
            "the {name} page's older cursor diverged"
        );
    }

    let single: wire::Single<wire::MessageEnvelope> =
        serde_json::from_str(MESSAGE_TOOLS_SINGLE).expect("the recorded message is valid");
    let whole = projection::message(single.data)
        .expect("the recorded message parses")
        .expect("assistant messages are kept");
    assert_eq!(normalize_message(&whole), fixture.whole_message);
}

/// A shelled page replaces nothing a transcript holds whole, and the whole
/// message completes a shelled call.
#[test]
fn shells_never_replace_whole_results() {
    let whole = project_page(MESSAGES_TOOLS, 50).messages;
    let shelled = project_page(MESSAGES_TOOLS_SHELLED, 50).messages;
    assert_ne!(whole, shelled, "the shelled page leaves results out");

    let mut transcript = Transcript::from_history(whole.clone());
    let _ = transcript.replace(shelled.clone());
    assert_eq!(transcript.messages(), whole.as_slice());

    let mut transcript = Transcript::from_history(shelled);
    let single: wire::Single<wire::MessageEnvelope> =
        serde_json::from_str(MESSAGE_TOOLS_SINGLE).expect("valid");
    let completed = projection::message(single.data)
        .expect("parses")
        .expect("kept");
    let row = transcript
        .row_of(&completed.info.id)
        .expect("the page holds the message");
    let _ = transcript.push(completed.clone());
    assert_eq!(transcript.message(row), Some(&completed));
}

#[test]
fn history_step_boundaries_do_not_replace_measured_text_intervals() {
    let streamed = "Use **bold** before the question.";
    for (read_text, expected_text) in [
        ("Use **bold**", streamed),
        (streamed, streamed),
        ("Corrected **answer**.", "Corrected **answer**."),
    ] {
        let page = project_page(
            &json!({
                "data": [
                    {
                        "id": "answer", "type": "assistant", "time": {"created": 1000},
                        "agent": "build", "model": {"id": "fixture", "providerID": "fixture"},
                        "content": [
                            {"type": "text", "text": read_text},
                            {"type": "reasoning", "text": "Thinking",
                             "time": {"created": 2220, "completed": 2250}}
                        ]
                    },
                    {"id": "prompt", "type": "user", "time": {"created": 900}, "text": "Start"}
                ]
            })
            .to_string(),
            50,
        );
        let history = page.messages;
        let answer = history
            .last()
            .expect("the assistant step follows its prompt");
        assert_eq!(answer.info.role, Role::Assistant);
        assert_eq!(
            answer.parts[0].time,
            PartTime {
                start: Some(1000),
                end: Some(1000),
            }
        );
        let message_id = answer.info.id.clone();
        let mut live = answer.clone();
        live.parts.clear();
        let mut transcript = Transcript::from_history(vec![history[0].clone(), live]);
        let id = history[1].parts[0].id.clone();
        let mut part = Part::text(id, streamed);
        part.time.start = Some(1200);
        let _ = transcript.apply(TranscriptEvent::PartUpdated {
            message_id: message_id.clone(),
            part: part.clone(),
        });
        let since = transcript.revision();
        part.time.end = Some(2200);
        let _ = transcript.apply(TranscriptEvent::PartUpdated {
            message_id: message_id.clone(),
            part: part.clone(),
        });
        let expected_reasoning = history[1].parts[1].clone();
        let _ = transcript.materialize(history, since);
        let _ = transcript.apply(TranscriptEvent::MessageCompleted {
            message_id,
            completed: 2300,
            outcome: StepOutcome {
                tokens: Some(TokenUsage {
                    output: 100,
                    ..TokenUsage::default()
                }),
                ..StepOutcome::default()
            },
        });

        let parts = &transcript.messages()[1].parts;
        assert_eq!(parts[0].content, Part::text(part.id, expected_text).content);
        assert_eq!(parts[1], expected_reasoning);
        let stats = latest_completed_turn(transcript.messages()).expect("finished turn");
        assert_eq!(
            stats.response_tokens_per_second.map(format_rate),
            Some("~100 tok/s".to_owned()),
            "read text {read_text:?}, merged timing {:?}",
            parts[0].time
        );
        assert_eq!(parts[0].time, part.time);
    }
}

/// Replaying the live stream rebuilds the transcript the history read returns.
///
/// Idle records exist only in history: the live stream reports the end of a
/// turn as a status change.
#[test]
fn replayed_events_converge_on_the_history() {
    for (session, frames, history) in [
        (RECORDED_SESSION, FRAMES_RECORDED, MESSAGES_RECORDED),
        (TOOLS_SESSION, FRAMES_TOOLS, MESSAGES_TOOLS),
    ] {
        let frames: Vec<Value> = serde_json::from_str(frames).expect("valid");
        let session = SessionId::from(session);
        let mut transcript = Transcript::new();
        for frame in frames {
            let decoded = event::decode_frame(&frame.to_string()).expect("recorded frames decode");
            for event in decoded.events {
                if let ServerEvent::Transcript { session_id, event } = event
                    && session_id == session
                {
                    let change = transcript.apply(event);
                    assert_ne!(
                        change,
                        TranscriptChange::NeedsReconcile,
                        "a recorded event of {session} refers to a message the stream announced"
                    );
                }
            }
        }
        let replayed: Vec<Value> = transcript.messages().iter().map(without_times).collect();
        let expected: Vec<Value> = project_page(history, 50)
            .messages
            .iter()
            .filter(|message| message.info.role != Role::Idle)
            .map(without_times)
            .collect();
        assert!(
            !expected.is_empty(),
            "the history of {session} has messages"
        );
        assert_eq!(replayed, expected, "the replay of {session} diverged");
    }
}

/// The session-level effects of one event, normalized as the fixture
/// normalizes the UI's sync events.
fn session_effect(event: &ServerEvent) -> Option<Value> {
    match event {
        ServerEvent::SessionCreated(record) => {
            Some(json!({"type": "created", "session": normalize_session(record)}))
        }
        ServerEvent::SessionPatched { session_id, patch } => {
            let mut value = json!({"type": "patched", "sessionId": session_id.as_str()});
            let fields = [
                ("title", patch.title.as_ref().map(|title| json!(title))),
                (
                    "directory",
                    patch.directory.as_ref().map(|directory| json!(directory)),
                ),
                (
                    "projectId",
                    patch.project_id.as_ref().map(|id| json!(id.as_str())),
                ),
                ("updated", patch.updated.map(|time| json!(time))),
                ("idle", patch.idle.map(|time| json!(time))),
                ("archived", patch.archived.map(|time| json!(time))),
                (
                    "overlay",
                    patch.metadata.as_ref().map(|facts| {
                        json!({
                            "pinned": facts.overlay.pinned_at.is_some(),
                            "inWork": facts.overlay.in_work,
                            "btw": facts.kind == SessionKind::Btw,
                        })
                    }),
                ),
                ("model", patch.model.as_ref().map(normalize_model)),
                ("agent", patch.agent.as_ref().map(|agent| json!(agent))),
            ];
            for (key, field) in fields {
                if let Some(field) = field {
                    value[key] = field;
                }
            }
            Some(value)
        }
        ServerEvent::SessionDeleted { session_id } => {
            Some(json!({"type": "deleted", "sessionId": session_id.as_str()}))
        }
        ServerEvent::SessionStatus { session_id, status } => Some(json!({
            "type": "status",
            "sessionId": session_id.as_str(),
            "status": match status {
                LiveStatus::Busy => "busy",
                LiveStatus::Idle => "idle",
                LiveStatus::Retry => "retry",
            },
        })),
        _ => None,
    }
}

/// Session records, patches, removals and live status follow the UI's
/// classification of the same frames, in the same order.
#[test]
fn session_events_match_the_ui() {
    let fixture = fixture();
    for (name, frames) in [("recorded", FRAMES_RECORDED), ("tools", FRAMES_TOOLS)] {
        let frames: Vec<Value> = serde_json::from_str(frames).expect("valid");
        let mut effects = Vec::new();
        for frame in frames {
            let decoded = event::decode_frame(&frame.to_string()).expect("recorded frames decode");
            effects.extend(decoded.events.iter().filter_map(session_effect));
        }
        assert_eq!(
            effects, fixture.session_events[name],
            "the {name} session events diverged"
        );
    }
}

/// Replaying a recorded stream into the index rebuilds the session the
/// server lists afterwards.
#[test]
fn replayed_session_events_converge_on_the_listing() {
    let page: wire::Page<wire::Session> = serde_json::from_str(SESSIONS).expect("valid");
    let listed = page
        .data
        .into_iter()
        .map(projection::session)
        .find(|session| session.id.as_str() == RECORDED_SESSION)
        .expect("the listing holds the recorded session");
    let mut index = SessionIndex::new();
    let ticket = index.begin_load();
    let _ = index.complete_load(ticket, Vec::new());
    let frames: Vec<Value> = serde_json::from_str(FRAMES_RECORDED).expect("valid");
    for frame in frames {
        let decoded = event::decode_frame(&frame.to_string()).expect("recorded frames decode");
        let _ = index.apply(
            decoded
                .events
                .iter()
                .filter_map(ServerEvent::session_change),
        );
    }
    let replayed = index
        .get(&SessionId::from(RECORDED_SESSION))
        .expect("the stream created the session");
    assert!(
        replayed.same_structure(&listed),
        "replayed {replayed:?} and listed {listed:?} differ"
    );
    // Recency differs by design: events stamp their own time, as the UI does.
    assert_eq!(replayed.time.idle, listed.time.idle);
}

fn located<T: serde::de::DeserializeOwned>(raw: &str) -> T {
    let located: wire::Located<T> = serde_json::from_str(raw).expect("the recording is valid");
    located.data
}

#[test]
fn catalog_requests_match_the_official_client() {
    let fixture = fixture();
    let client = ServerClient::new(
        Endpoint::parse(&fixture.base_url).expect("the fixture base URL is valid"),
        Credential::None,
    )
    .expect("a client builds");
    for (name, route) in [
        ("agents", "agent"),
        ("models", "model"),
        ("default model", "model/default"),
        ("providers", "provider"),
        ("config", "config"),
        ("mcp servers", "mcp"),
    ] {
        let recorded = request(&fixture, name);
        let built = client
            .get_request(client.opencode_url(route), Some(&fixture.scoped_directory))
            .build()
            .expect("the request builds");
        assert_eq!(recorded.method, "GET");
        assert_eq!(built.url().path(), recorded.path, "{name}");
        assert_eq!(sorted_query(built.url()), recorded.query, "{name}");
        assert_eq!(
            built
                .headers()
                .get("x-opencode-directory")
                .and_then(|value| value.to_str().ok()),
            recorded.directory_header.as_deref(),
            "{name} is read in the active directory"
        );
    }
}

#[test]
fn catalogs_project_as_the_ui_does() {
    let fixture = fixture();
    let agents: Vec<Value> = located::<Vec<wire::AgentInfo>>(AGENTS)
        .into_iter()
        .map(projection::agent)
        .map(|agent| {
            json!({
                "name": agent.name,
                "displayName": agent.display_name,
                "mode": agent.mode.map(|mode| match mode {
                    AgentMode::Primary => "primary",
                    AgentMode::Subagent => "subagent",
                    AgentMode::All => "all",
                }),
                "hidden": agent.hidden,
                "model": agent.model.as_ref().map(normalize_model),
                "color": agent.color,
            })
        })
        .collect();
    assert_eq!(agents, fixture.catalog.agents);

    let models: Vec<Value> = located::<Vec<wire::ModelInfo>>(MODELS)
        .into_iter()
        .map(projection::model)
        .map(|model| {
            json!({
                "modelId": model.provider_model_id.as_deref().unwrap_or(&model.id),
                "id": model.id,
                "providerId": model.provider_id,
                "name": model.name,
                "enabled": model.enabled,
                "variants": model.variants,
                "contextLimit": model.context_limit,
            })
        })
        .collect();
    assert_eq!(models, fixture.catalog.models);

    let providers: Vec<Value> = located::<Vec<wire::ProviderInfo>>(PROVIDERS)
        .into_iter()
        .map(projection::provider)
        .map(|provider| json!({"id": provider.id, "name": provider.name, "enabled": provider.enabled}))
        .collect();
    assert_eq!(providers, fixture.catalog.providers);

    let default_model: Option<wire::DefaultModel> = located(MODEL_DEFAULT);
    assert_eq!(
        default_model
            .map(|model| json!({"providerId": model.provider_id, "modelId": model.model_id})),
        Some(fixture.catalog.default_model)
    );

    let entries: Vec<wire::ConfigEntry> =
        serde_json::from_str(CONFIG).expect("the recording is valid");
    let defaults = catalog::opencode_defaults(&catalog::fold_config(entries));
    assert_eq!(
        json!({"defaultAgent": defaults.default_agent, "model": defaults.model}),
        fixture.catalog.opencode_defaults
    );

    let servers: Vec<wire::McpServer> = located(MCP);
    assert_eq!(
        catalog::connected_count(&servers),
        fixture.catalog.mcp_connected
    );
}
