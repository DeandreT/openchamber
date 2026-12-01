//! The four GETs made when Settings opens Web search.

use openchamber_native_transport::web_search::{KeyStatus, WebSearchSelection, WebSearchSnapshot};

use super::{
    Credential, Endpoint, Recorded, Reply, Server, ServerClient, TransportError, Value, json,
};

const PROJECT: &str = "/work/project A";
const OTHER: &str = "/work/other";
const PROVIDERS: &str = "/api/websearch/provider";
const INTEGRATIONS: &str = "/api/integration";
const CONFIG: &str = "/api/config";
const SOURCE: &str = "/api/config/websearch";

fn fixture() -> Value {
    serde_json::from_str(include_str!("../fixtures/wire/web-search.json")).expect("web search GETs")
}

// The three OpenCode routes take a directory header. OpenChamber's source
// lookup takes a query instead. Both hosts have the same reverse-proxy prefix.
fn route(request: &Recorded) -> (&str, &str) {
    assert_eq!(request.method, "GET");
    assert!(request.body.is_empty());
    assert!(request.header("authorization").is_none());
    let path = request.target.strip_prefix("/prefix").expect("host prefix");
    let header = request.header("x-opencode-directory");
    match path.split_once('?') {
        Some((SOURCE, "directory=%2Fwork%2Fproject+A")) if header.is_none() => (SOURCE, PROJECT),
        Some((SOURCE, "directory=%2Fwork%2Fother")) if header.is_none() => (SOURCE, OTHER),
        None if path != SOURCE => match header {
            Some("%2Fwork%2Fproject%20A") => (path, PROJECT),
            Some("%2Fwork%2Fother") => (path, OTHER),
            _ => panic!("missing or wrong directory on {path}"),
        },
        _ => panic!("unexpected project-source target {path}"),
    }
}

fn response(page: &Value, path: &str) -> Reply {
    Reply::json(page.get(path).expect("scripted GET").clone())
}

fn client(server: &Server) -> ServerClient {
    ServerClient::new(server.endpoint(), Credential::None).expect("client")
}

async fn read_with(path: &'static str, reply: Reply) -> Result<WebSearchSnapshot, TransportError> {
    let page = fixture();
    let server = Server::start(
        move |request| {
            let (requested, _) = route(request);
            if requested == path {
                reply.clone()
            } else {
                response(&page, requested)
            }
        },
        vec![],
    )
    .await;
    let result = client(&server).web_search(Some(PROJECT)).await;
    let requests = server.requests();
    let routes: Vec<_> = requests.iter().map(route).collect();
    assert!(routes.contains(&(path, PROJECT)));
    if result.is_ok() {
        assert!(routes.contains(&(INTEGRATIONS, PROJECT)));
    }
    result
}

#[tokio::test]
async fn scoped_catalogs_show_providers_accounts_and_the_project_choice() {
    let page = fixture();
    let mut other = page.clone();
    for path in [PROVIDERS, INTEGRATIONS] {
        other[path]["location"]["directory"] = json!(OTHER);
    }
    other[CONFIG] = json!([page[CONFIG][0]]);
    other[SOURCE] = json!({"projectPath": null});
    let a = Server::start(
        move |request| {
            let (path, directory) = route(request);
            response(if directory == PROJECT { &page } else { &other }, path)
        },
        vec![],
    )
    .await;
    let mut independent = fixture();
    independent[CONFIG] = json!([independent[CONFIG][0]]);
    independent[CONFIG][0]["info"]["websearch"]["provider"] = json!("exa");
    independent[SOURCE] = json!({"projectPath": null});
    independent[INTEGRATIONS]["data"][0]["connections"] = json!([]);
    let b = Server::start(
        move |request| response(&independent, route(request).0),
        vec![],
    )
    .await;

    let a_client = client(&a);
    let project = a_client
        .web_search(Some(PROJECT))
        .await
        .expect("scoped catalogs");
    let names: Vec<_> = project
        .providers
        .iter()
        .map(|p| (p.id.as_str(), p.name.as_str()))
        .collect();
    assert_eq!(names, [("tavily", "Tavily"), ("exa", "Exa")]);
    assert_eq!(project.selection, WebSearchSelection::Off);
    assert_eq!(
        project.project_override.as_deref(),
        Some("/work/project A/opencode.json")
    );
    let accounts = project.accounts.expect("scoped integration catalog");
    assert_eq!(
        accounts.access["tavily"].key,
        KeyStatus::Stored {
            ids: vec!["cred_fixture".into()]
        }
    );
    assert_eq!(accounts.access["exa"].key, KeyStatus::None);

    let second = client(&b)
        .web_search(Some(PROJECT))
        .await
        .expect("independent host");
    assert_eq!(second.selection, WebSearchSelection::Provider("exa".into()));
    assert!(second.project_override.is_none());
    assert_eq!(
        second.accounts.expect("B accounts").access["tavily"].key,
        KeyStatus::None
    );

    let global = a_client
        .web_search(Some(OTHER))
        .await
        .expect("second directory on A");
    assert_eq!(
        global.selection,
        WebSearchSelection::Provider("tavily".into())
    );
    assert!(global.project_override.is_none());
    assert_eq!(global.accounts.expect("A accounts").access, accounts.access);
    assert_eq!((a.requests().len(), b.requests().len()), (8, 4));
}

#[tokio::test]
async fn a_bare_provider_list_is_malformed() {
    // This control lets the original provider decoder reach the scoped integration reply.
    let providers = fixture()[PROVIDERS]["data"].clone();
    let error = read_with(PROVIDERS, Reply::json(providers))
        .await
        .expect_err("unscoped providers");
    assert!(matches!(error, TransportError::Malformed(_)));
}

#[tokio::test]
async fn empty_scoped_catalogs_are_known() {
    let empty = json!({"location": {"directory": PROJECT}, "data": []});
    let page = read_with(PROVIDERS, Reply::json(empty.clone()))
        .await
        .expect("no providers");
    assert!(page.providers.is_empty());
    assert!(page.accounts.is_some());
    let page = read_with(INTEGRATIONS, Reply::json(empty))
        .await
        .expect("no integrations");
    let accounts = page.accounts.expect("known empty catalog");
    assert_eq!(accounts.access["tavily"].key, KeyStatus::Unsupported);
    assert!(accounts.connectable.is_empty());
}

#[tokio::test]
async fn required_reads_keep_http_and_malformed_errors() {
    for path in [PROVIDERS, CONFIG] {
        for status in [404, 503] {
            let result =
                read_with(path, Reply::with_status(status, "application/json", "{}")).await;
            assert!(matches!(result, Err(TransportError::Http { status: got }) if got == status));
        }
        let result = read_with(path, Reply::with_status(401, "application/json", "{}")).await;
        assert!(matches!(
            result,
            Err(TransportError::AuthenticationRequired)
        ));
    }
    for (path, body) in [
        (PROVIDERS, json!({"location": {"directory": PROJECT}})),
        (PROVIDERS, json!({"data": {}})),
        (PROVIDERS, json!({"data": [{"name": "No id"}]})),
        (CONFIG, json!({"data": []})),
    ] {
        let result = read_with(path, Reply::json(body)).await;
        assert!(matches!(result, Err(TransportError::Malformed(_))));
    }
}

#[tokio::test]
async fn no_listening_service_is_a_read_failure() {
    let socket = tokio::net::TcpSocket::new_v4().expect("IPv4 socket");
    socket
        .bind(([127, 0, 0, 1], 0).into())
        .expect("reserve a port without listening");
    let address = socket.local_addr().expect("reserved address");
    let endpoint = Endpoint::parse(&format!("http://{address}")).expect("endpoint");
    let client = ServerClient::new(endpoint, Credential::None).expect("client");
    let result = client.web_search(Some(PROJECT)).await;
    assert!(matches!(
        result,
        Err(TransportError::Unreachable(_) | TransportError::TimedOut)
    ));
}

#[tokio::test]
async fn missing_or_malformed_optional_reads_degrade_independently() {
    for reply in [
        Reply::with_status(404, "application/json", "{}"),
        Reply::with_status(503, "application/json", "{}"),
        Reply::json(json!({"location": {"directory": PROJECT}})),
        Reply::json(json!({"data": null})),
        Reply::json(json!([])),
    ] {
        let page = read_with(INTEGRATIONS, reply)
            .await
            .expect("required reads succeeded");
        assert!(page.accounts.is_none(), "key status is unknown");
        assert_eq!(
            page.project_override.as_deref(),
            Some("/work/project A/opencode.json")
        );
        assert_eq!(page.selection, WebSearchSelection::Off);
    }
    for reply in [
        Reply::with_status(404, "application/json", "{}"),
        Reply::json(json!(false)),
    ] {
        let page = read_with(SOURCE, reply).await.expect("source is optional");
        assert!(page.project_override.is_none());
        assert_eq!(page.selection, WebSearchSelection::Off);
        assert!(page.accounts.is_some());
    }
}
