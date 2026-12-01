use super::{Credential, Reply, Server, ServerClient, TransportError, Value, json};

fn current() -> Value {
    json!({
        "available": false, "currentVersion": "1:2.7.0-1", "version": null,
        "channel": "stable", "installBlocked": "desktop-host",
        "packageManager": "apt", "updateOwner": "native-desktop"
    })
}

fn offered() -> Value {
    let mut reply = current();
    reply["available"] = json!(true);
    reply["version"] = json!("1:2.7.1-1");
    reply["artifact"] = json!({
        "name": "native-test_2.7.1-1_amd64.deb", "package": "native-test",
        "version": "1:2.7.1-1", "architecture": "amd64", "size": 560,
        "sha512": format!("{}==", "A".repeat(86))
    });
    reply
}

#[tokio::test]
async fn explicit_checks_keep_failure_distinct_from_current_and_offer() {
    use std::sync::Mutex;

    let replies = Mutex::new(vec![
        Reply::json(offered()),
        Reply::with_status(503, "application/json", r#"{"available":false}"#),
        Reply::json(current()),
    ]);
    let server = Server::start(
        move |_| {
            replies
                .lock()
                .expect("replies")
                .pop()
                .expect("one GET per check")
        },
        vec![],
    )
    .await;
    let client = ServerClient::new(
        server.endpoint(),
        Credential::ClientToken("oc_client_fixture".into()),
    )
    .expect("client");
    let result = client.native_deb_update().await.expect("current");
    assert_eq!(result.current_version, "1:2.7.0-1");
    assert_eq!(result.offer, None);
    assert!(matches!(
        client.native_deb_update().await,
        Err(TransportError::Http { status: 503 })
    ));
    let result = client.native_deb_update().await.expect("retry");
    assert_eq!(result.channel, "stable");
    let offer = result.offer.expect("reported offer");
    assert_eq!(offer.version, "1:2.7.1-1");
    assert_eq!(offer.filename, "native-test_2.7.1-1_amd64.deb");
    assert_eq!(offer.size, 560);
    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    for request in requests {
        assert_eq!(request.method, "GET");
        assert_eq!(
            request.target,
            "/prefix/api/openchamber/update-check?appType=desktop-native&reportUsage=false"
        );
        assert_eq!(
            request.header("authorization"),
            Some("Bearer oc_client_fixture")
        );
        assert!(request.header("x-opencode-directory").is_none() && request.body.is_empty());
    }
}

#[tokio::test]
async fn dropping_a_pending_check_closes_the_read_without_another_request() {
    use std::time::Duration;
    use tokio::time::{sleep, timeout};

    let server = Server::start(
        |_| {
            let mut reply = Reply::json(offered());
            reply.delay = Duration::from_secs(15);
            reply
        },
        vec![],
    )
    .await;
    let client = ServerClient::new(server.endpoint(), Credential::None).expect("client");
    let read = tokio::spawn(async move { client.native_deb_update().await });
    timeout(Duration::from_secs(3), async {
        while server.requests().is_empty() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("received the check");
    read.abort();
    assert!(read.await.expect_err("cancelled check").is_cancelled());
    timeout(Duration::from_secs(3), async {
        while *server.abandoned.lock().expect("abandoned requests") == 0 {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("server observed the disconnect");
    assert_eq!(server.requests().len(), 1);
    assert_eq!(server.requests()[0].method, "GET");
}

#[tokio::test]
async fn a_different_owner_or_inconsistent_offer_is_not_a_desktop_result() {
    for (pointer, replacement) in [
        ("/updateOwner", json!("electron-updater")),
        ("/packageManager", json!("npm")),
        ("/installBlocked", Value::Null),
        ("/version", json!("1:3.0.0-1")),
        ("/artifact/name", json!("other_2.7.1-1_amd64.deb")),
        ("/artifact/sha512", json!("invalid")),
        ("/artifact/size", json!(0)),
        ("/available", json!(false)),
    ] {
        let mut body = offered();
        *body.pointer_mut(pointer).expect("fixture field") = replacement;
        let server = Server::start(move |_| Reply::json(body.clone()), vec![]).await;
        let client = ServerClient::new(server.endpoint(), Credential::None).expect("client");
        assert!(
            matches!(
                client.native_deb_update().await,
                Err(TransportError::Malformed(_))
            ),
            "{pointer}"
        );
        assert_eq!(server.requests().len(), 1);
    }
}
