//! Raw HTTP fixtures deliberately never decode through serde_json::Value.

use super::*;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Debug)]
struct Request {
    head: String,
    body: String,
}

type Route = Box<dyn Fn(&Request) -> (u16, String, Option<usize>) + Send + Sync>;

async fn serve(route: Route) -> (ServerClient, Arc<Mutex<Vec<Request>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("address");
    let log = Arc::new(Mutex::new(Vec::new()));
    let recorded = log.clone();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.expect("connection");
            let mut bytes = Vec::new();
            let end = loop {
                let mut chunk = [0_u8; 4096];
                let count = socket.read(&mut chunk).await.expect("header");
                assert!(count > 0);
                bytes.extend_from_slice(&chunk[..count]);
                if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                    break end + 4;
                }
                assert!(bytes.len() < 32768);
            };
            let head = String::from_utf8(bytes[..end].to_vec()).expect("headers");
            assert!(
                head.to_ascii_lowercase()
                    .contains("authorization: bearer oc_client_synthetic")
            );
            let length = head
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().expect("length"))
                })
                .unwrap_or_default();
            while bytes.len() < end + length {
                let mut chunk = [0_u8; 4096];
                let count = socket.read(&mut chunk).await.expect("body");
                assert!(count > 0);
                bytes.extend_from_slice(&chunk[..count]);
            }
            let request = Request {
                head,
                body: String::from_utf8(bytes[end..end + length].to_vec()).expect("raw JSON UTF-8"),
            };
            let (status, body, advertised) = route(&request);
            recorded.lock().expect("log").push(request);
            let header = format!(
                "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                advertised.unwrap_or(body.len())
            );
            if socket.write_all(header.as_bytes()).await.is_ok() {
                let _ = socket.write_all(body.as_bytes()).await;
            }
        }
    });
    let client = ServerClient::new(
        crate::endpoint::Endpoint::parse(&format!("http://{address}/")).expect("endpoint"),
        crate::credential::Credential::ClientToken("oc_client_synthetic".into()),
    )
    .expect("client");
    (client, log)
}

const DEFINITION: &str = r##"{"metadata":{"id":"id\ud800","name":"A\ud800B"},"config":{"fonts":{"sans":"font\udc00"}},"colors":{"syntax":{"tokens":{"\ud800":"#abc"}}},"hostExtra":{"n":1e400,"s":"\udc00"}}"##;

#[tokio::test]
async fn import_reply_list_and_preference_roundtrip_preserve_raw_units() {
    let held = Arc::new(Mutex::new(String::new()));
    let stored = held.clone();
    let (client, log) = serve(Box::new(move |request| {
        if request.head.starts_with("POST /api/config/themes ") {
            let envelope = ThemeFields::parse(&request.body).expect("raw envelope");
            let definition = envelope.required("theme").expect("theme").get().to_owned();
            assert_eq!(definition, DEFINITION);
            *stored.lock().expect("stored") = definition.clone();
            (201, object_json([("theme", definition.as_str())]), None)
        } else if request.head.starts_with("GET /api/config/themes ") {
            let definition = stored.lock().expect("stored").clone();
            (
                200,
                format!(r#"{{"themes":[{definition},null,{{"metadata":{{"id":"healthy"}}}}]}}"#),
                None,
            )
        } else if request.head.starts_with("PUT ") {
            assert!(
                request
                    .head
                    .to_ascii_lowercase()
                    .contains("content-type: application/json")
            );
            (200, request.body.clone(), None)
        } else {
            panic!("unexpected request");
        }
    }))
    .await;
    let original = theme_json::document(DEFINITION).expect("lossless document");
    let saved = client.import_theme(&original).await.expect("POST 201");
    assert_eq!(saved, original);
    let list = client.custom_themes().await.expect("reload");
    assert_eq!(
        list.len(),
        3,
        "invalid domain siblings remain independently readable"
    );
    assert_eq!(list[0], original);
    assert_eq!(list[2].json(), r#"{"metadata":{"id":"healthy"}}"#);
    let id = JsString::from_units(vec![65, 0xd800, 66]);
    let preferences = ThemePreferences {
        use_system_theme: Some(false),
        theme_variant: Some("dark".into()),
        theme_id: Some(id.clone()),
        dark_theme_id: Some(id),
        light_theme_id: Some("healthy".into()),
    };
    assert_eq!(
        client
            .save_theme_preferences(&preferences)
            .await
            .expect("preferences"),
        preferences
    );
    let log = log.lock().expect("log");
    assert_eq!(log.len(), 3);
    assert_eq!(log[0].body, object_json([("theme", DEFINITION)]));
    assert!(
        log[2]
            .head
            .starts_with("PUT /api/config/settings?surface=desktop ")
    );
}

#[tokio::test]
async fn failed_write_and_unencodable_delete_have_no_success_receipt() {
    let (client, log) = serve(Box::new(|request| {
        if request.head.starts_with("PUT ") {
            (200, "{}".into(), None)
        } else {
            (409, "{}".into(), None)
        }
    }))
    .await;
    let preferences = ThemePreferences {
        theme_id: Some(JsString::from_units(vec![0xd800])),
        ..Default::default()
    };
    assert!(client.save_theme_preferences(&preferences).await.is_err());
    assert_eq!(
        preferences.theme_id.as_ref().expect("retained").units(),
        &[0xd800]
    );
    assert!(
        client
            .delete_theme(preferences.theme_id.as_ref().expect("id"))
            .await
            .is_err()
    );
    assert!(matches!(
        client
            .import_theme(&theme_json::document(DEFINITION).expect("document"))
            .await,
        Err(ThemeError::Conflict)
    ));
    assert_eq!(
        log.lock().expect("log").len(),
        2,
        "encodeURIComponent refusal sends no DELETE"
    );
}

#[tokio::test]
async fn catalog_envelopes_and_preferences_use_last_equivalent_key() {
    let (client, _) = serve(Box::new(|request| {
        let body = if request.head.starts_with("GET ") {
            r#"{"themeId":1e400,"theme\u0049d":"A\ud800B","ignored":[1e400,"\udc00"]}"#
        } else if request.head.contains("/search ") {
            r#"{"items":[{"namespace":"n\ud800","name":"extension","version":"1","label":0,"l\u0061bel":"A\ud800B","icon":null}]}"#
        } else {
            let request = ThemeFields::parse(&request.body).expect("package request");
            assert_eq!(field_string(&request, "namespace").expect("namespace").units(), &[110, 0xd800]);
            r#"{"items":[{"path":"p\ud800.json","name":"A\ud800B","text":"{\"name\":\"A\\ud800B\"}","error":false}]}"#
        };
        (200, body.into(), None)
    })).await;
    assert_eq!(
        client
            .theme_preferences()
            .await
            .expect("settings")
            .theme_id
            .expect("id")
            .units(),
        &[65, 0xd800, 66]
    );
    let extensions = client.search_theme_catalog("a").await.expect("catalog");
    assert_eq!(extensions[0].label.units(), &[65, 0xd800, 66]);
    let sources = client.theme_package(&extensions[0]).await.expect("package");
    assert_eq!(sources[0].name.units(), &[65, 0xd800, 66]);
    assert_eq!(
        sources[0].path.units(),
        &[112, 0xd800, 46, 106, 115, 111, 110]
    );
}

#[tokio::test]
async fn malformed_response_grammar_and_response_limit_fail_closed() {
    for body in [
        r#"{"themes":[{"ignored":01}]}"#,
        r#"{"themes":[{"ignored":"\ud80x"}]}"#,
        r#"{"themes":[]}{}"#,
        r#"{"themes":[1,]}"#,
    ] {
        let body = body.to_owned();
        let (client, _) = serve(Box::new(move |_| (200, body.clone(), None))).await;
        assert!(client.custom_themes().await.is_err());
    }
    let (client, _) = serve(Box::new(|_| {
        (200, String::new(), Some(MAX_RESPONSE_BYTES + 1))
    }))
    .await;
    assert!(client.custom_themes().await.is_err());
    let (client, _) = serve(Box::new(|_| {
        let mut body = String::from(r#"{"themes":[]}"#);
        body.extend(std::iter::repeat_n(' ', MAX_RESPONSE_BYTES - body.len()));
        (200, body, None)
    }))
    .await;
    assert!(
        client
            .custom_themes()
            .await
            .expect("exact response byte limit")
            .is_empty()
    );
}

#[tokio::test]
async fn streamed_response_without_length_cannot_exceed_the_same_limit() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("connection");
        let mut request = Vec::new();
        loop {
            let mut chunk = [0_u8; 4096];
            let count = socket.read(&mut chunk).await.expect("request");
            assert!(count > 0);
            request.extend_from_slice(&chunk[..count]);
            if request.windows(4).any(|part| part == b"\r\n\r\n") {
                break;
            }
        }
        socket.write_all(b"HTTP/1.1 200 Fixture\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n").await.expect("header");
        let chunk = [b' '; 4096];
        let mut left = MAX_RESPONSE_BYTES + 1;
        while left > 0 {
            let length = left.min(chunk.len());
            if socket.write_all(&chunk[..length]).await.is_err() {
                break;
            }
            left -= length;
        }
    });
    let client = ServerClient::new(
        crate::endpoint::Endpoint::parse(&format!("http://{address}/")).expect("endpoint"),
        crate::credential::Credential::None,
    )
    .expect("client");
    assert!(client.custom_themes().await.is_err());
    server.await.expect("fixture ended");
}
