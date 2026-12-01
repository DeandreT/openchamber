//! Manual checks against held HTTP replies from the bundled Bun bootstrap.

use super::*;
use crate::managed_host_supervisor::StopOutcome;
use crate::workspace::Source;
use std::cell::RefCell;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::rc::Rc;
use std::time::{Duration, Instant};

const GET: &str = "GET /api/openchamber/update-check?appType=desktop-native&reportUsage=false";
const DEADLINE: Duration = Duration::from_secs(15);

// Each case needs its own launch environment. Do not change the environment
// of the process in which other desktop tests might be running.
fn isolated(case: &str) -> std::io::Result<()> {
    struct Directory(PathBuf);
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let root = std::env::temp_dir().join(format!("oc-update-{case}-{}", std::process::id()));
    fs::create_dir(&root)?;
    let _cleanup = Directory(root.clone());
    let resources = root.join("resources");
    for dir in ["bun", "server/server", "web-dist", "opencode-cli"] {
        fs::create_dir_all(resources.join(dir))?;
    }
    let bun = PathBuf::from(std::env::var_os("OPENCHAMBER_TEST_BUN").expect("pinned Bun path"));
    let bundled = resources
        .join("bun")
        .join(if cfg!(windows) { "bun.exe" } else { "bun" });
    if fs::hard_link(&bun, &bundled).is_err() {
        fs::copy(&bun, &bundled)?;
    }
    let engine = resources.join("opencode-cli").join(if cfg!(windows) {
        "opencode.exe"
    } else {
        "opencode"
    });
    fs::write(&engine, b"fixture presence only")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(engine, fs::Permissions::from_mode(0o700))?;
    }
    fs::write(resources.join("web-dist/index.html"), "")?;
    fs::write(
        resources.join("server/package.json"),
        r#"{"type":"module"}"#,
    )?;
    fs::write(
        resources.join("server/server/index.js"),
        include_bytes!("../tests/fixtures/managed-update.mjs"),
    )?;
    let mut child = Command::new(std::env::current_exe()?);
    child
        .args([
            "--exact",
            "managed_host_link::tests::managed_launch",
            "--ignored",
            "--nocapture",
        ])
        .current_dir(&root)
        .env_clear();
    for key in ["SystemRoot", "WINDIR", "SystemDrive"] {
        if let Some(value) = std::env::var_os(key) {
            child.env(key, value);
        }
    }
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
    ] {
        child.env(key, &root);
    }
    let status = child
        .env("OPENCHAMBER_NATIVE_BUNDLE", &root)
        .env("OC_TEST_UPDATE_WORK", &root)
        .env("OC_TEST_UPDATE_CASE", case)
        .env("BUN_RUNTIME_TRANSPILER_CACHE_PATH", "0")
        .env("DO_NOT_TRACK", "1")
        .env("NO_PROXY", "127.0.0.1,localhost,::1")
        .status()?;
    assert!(status.success(), "managed launch: {status}");
    Ok(())
}

#[test]
#[ignore = "set OPENCHAMBER_TEST_BUN to the pinned Bun executable"]
fn a_duplicate_is_refused_and_retry_reads_again() {
    isolated("retry").expect("isolated retry case");
}

#[test]
#[ignore = "set OPENCHAMBER_TEST_BUN to the pinned Bun executable"]
fn obsolete_success_and_error_cannot_reach_a_window() {
    isolated("stale").expect("isolated callback case");
}

fn until(reason: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + DEADLINE;
    while !ready() {
        assert!(Instant::now() < deadline, "{reason}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn lines(name: String) -> Vec<String> {
    match fs::read_to_string(name) {
        Ok(text) => text
            .split_inclusive('\n')
            .filter_map(|s| s.strip_suffix('\n').map(str::to_owned))
            .collect(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => panic!("fixture log: {error}"),
    }
}

fn ready(host: &ManagedHost, attempt: usize) -> u32 {
    let port = host.port();
    let children = || lines(format!("children-{port}"));
    until("child bound the managed port", || {
        children().len() == attempt
    });
    let pid = children()[attempt - 1].parse::<u32>().expect("child PID");
    fs::write(format!("ready-{pid}"), "").expect("release readiness");
    until("supervisor authenticated the child's readiness", || {
        *host.subscribe().borrow() == HostState::Ready { port }
    });
    println!("managed ready: port={port} pid={pid} attempt={attempt}");
    pid
}

fn requests(pid: u32, count: usize) {
    until("managed GET count", || {
        lines(format!("requests-{pid}")).len() >= count
    });
    assert_eq!(
        lines(format!("requests-{pid}")),
        vec![GET.to_owned(); count]
    );
}

fn reply(pid: u32, id: usize, version_or_failure: &str) {
    let name = format!("reply-{pid}-{id}");
    fs::write(format!("{name}.partial"), version_or_failure).expect("prepare reply");
    fs::rename(format!("{name}.partial"), name).expect("release reply");
}

type Callbacks = Rc<RefCell<Vec<String>>>;

fn check(
    link: &mut ManagedLink,
    net: &Network,
    seen: &Callbacks,
    tag: &'static str,
) -> Result<impl Future<Output = ()> + use<>, CheckRefusal> {
    let seen = seen.clone();
    link.check_for_updates(net, move |result| {
        let value = match result {
            Ok(update) => update.current_version,
            Err(TransportError::Http { status }) => format!("HTTP {status}"),
            Err(other) => panic!("unexpected transport error: {other}"),
        };
        seen.borrow_mut().push(format!("{tag}={value}"));
    })
}

fn window(host: &ManagedHost) -> ManagedLink {
    ManagedLink::new(host, Arc::default())
}

fn calibrate(port: u16) {
    let mut socket = TcpStream::connect(("127.0.0.1", port)).expect("external listener");
    socket
        .set_read_timeout(Some(DEADLINE))
        .expect("read deadline");
    socket
        .write_all(b"GET /counter-control HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .expect("write counter control");
    let mut response = String::new();
    socket
        .read_to_string(&mut response)
        .expect("read counter control");
    assert!(response.starts_with("HTTP/1.1 200") && response.ends_with("counter ready"));
}

async fn retry(host: &ManagedHost, mut opening: ManagedLink, pid: u32) {
    // B runs under a different owner. Select B's saved profile while retaining
    // the original window link, then use the selected connection's executor.
    let mut b = ManagedHost::start(Some(Path::new("other-owner")));
    let b_pid = ready(&b, 1);
    calibrate(b.port());
    let b_url = format!("http://127.0.0.1:{}/", b.port());
    let profile = serde_json::json!({"version":1, "revision":1, "defaultHost":"host_fixture_b",
        "hosts":[{"id":"host_fixture_b","label":"Local","url":b_url}]});
    fs::write(
        crate::install_id::config_directory()
            .expect("private profile")
            .join("hosts.json"),
        profile.to_string(),
    )
    .expect("save external selection");
    let (Source::Server(selected), None) =
        crate::requested_source(&Arc::default()).expect("saved profile")
    else {
        panic!("a saved external profile must start without a managed link");
    };
    assert_eq!(selected.config.endpoint.as_str(), b_url);
    let net = &selected.network;
    let seen = Callbacks::default();
    let first = check(&mut opening, net, &seen, "first").expect("first check");
    requests(pid, 1);
    assert_eq!(
        check(&mut opening, net, &seen, "duplicate").err(),
        Some(CheckRefusal::Pending)
    );
    requests(pid, 1);

    let mut other = window(host);
    let independent = check(&mut other, net, &seen, "other-window").expect("independent window");
    requests(pid, 2);
    let endpoint = Endpoint::parse(&format!("http://127.0.0.1:{}", host.port()))
        .expect("managed loopback endpoint");
    let ordinary = net.run(async move {
        ServerClient::new(endpoint, Credential::None)?
            .native_deb_update()
            .await
    });
    requests(pid, 3);
    reply(pid, 3, "1.0.3");
    assert_eq!(
        ordinary
            .await
            .expect("direct task")
            .expect("direct read")
            .current_version,
        "1.0.3"
    );
    reply(pid, 2, "1.0.2");
    independent.await;
    reply(pid, 1, "fail");
    until("failed read finished before delivery", || net.is_idle());
    assert_eq!(
        check(&mut opening, net, &seen, "awaiting-callback").err(),
        Some(CheckRefusal::Pending)
    );
    first.await;

    let retry = check(&mut opening, net, &seen, "retry").expect("deliberate retry");
    requests(pid, 4);
    reply(pid, 4, "1.0.4");
    retry.await;
    let pending =
        check(&mut opening, net, &seen, "closed-pending").expect("new check after success");
    requests(pid, 5);
    drop(opening);
    until("close cancelled the held HTTP socket", || {
        lines(format!("closed-{pid}")).contains(&"5 false".to_owned())
    });
    pending.await;
    requests(pid, 5);
    assert_eq!(
        *seen.borrow(),
        ["other-window=1.0.2", "first=HTTP 503", "retry=1.0.4"]
    );
    calibrate(b.port());
    assert_eq!(
        lines(format!("requests-{b_pid}")),
        ["GET /counter-control"; 2]
    );
    println!(
        "retry: A=5 B=0 B-controls=2 raw=1.0.3 callbacks={:?} cancelled-socket=5",
        seen.borrow()
    );
    stop(&mut b);
}

// Both HTTP reads have finished on Tokio. Their distinct window callbacks
// have never been polled. This puts the lifecycle change in the delivery gap.
fn buffer_pair(
    net: &Network,
    links: [&mut ManagedLink; 2],
    pid: u32,
    first: usize,
    seen: &Callbacks,
) -> [impl Future<Output = ()> + use<>; 2] {
    let [a, b] = links;
    let success = check(a, net, seen, "obsolete-success").expect("first window admitted");
    requests(pid, first);
    let error = check(b, net, seen, "obsolete-error").expect("second window admitted");
    requests(pid, first + 1);
    reply(pid, first, "1.0.1");
    reply(pid, first + 1, "fail");
    until("both completed HTTP reads left the executor", || {
        net.is_idle()
    });
    [success, error]
}

fn stop(host: &mut ManagedHost) {
    assert_eq!(host.shutdown(), Some(StopOutcome::Graceful));
    let state = host.subscribe();
    assert_eq!(*state.borrow(), HostState::Stopped);
    assert!(state.has_changed().is_err());
    assert!(TcpStream::connect(("127.0.0.1", host.port())).is_err());
    println!(
        "stopped: port={} graceful, watch closed, listener closed",
        host.port()
    );
}

async fn stale(host: &mut ManagedHost, mut opening: ManagedLink, pid: u32, net: &Network) {
    let seen = Callbacks::default();
    let mut other = window(host);
    let old = buffer_pair(net, [&mut opening, &mut other], pid, 1, &seen);
    fs::write(format!("exit-{pid}"), "").expect("release the fixture crash");
    until("supervisor recorded the crash", || {
        matches!(*host.subscribe().borrow(), HostState::Recovering { .. })
    });
    let mut during_recovery = window(host);
    assert_eq!(
        check(&mut during_recovery, net, &seen, "recovering").err(),
        Some(CheckRefusal::NoReadyHost)
    );
    let next = ready(host, 2);
    assert_ne!(next, pid);
    requests(next, 0);
    let fresh = check(&mut opening, net, &seen, "replacement").expect("replacement ready");
    requests(next, 1);
    for callback in old {
        callback.await;
    }
    assert!(seen.borrow().is_empty());
    assert_eq!(
        check(&mut opening, net, &seen, "duplicate-replacement").err(),
        Some(CheckRefusal::Pending)
    );
    requests(next, 1);
    reply(next, 1, "2.0.1");
    fresh.await;

    let closed = buffer_pair(net, [&mut opening, &mut other], next, 2, &seen);
    drop((opening, other));
    let mut reopened = window(host);
    let fresh = check(&mut reopened, net, &seen, "reopened").expect("new window admitted");
    requests(next, 4);
    for callback in closed {
        callback.await;
    }
    reply(next, 4, "2.0.4");
    fresh.await;

    let mut last = window(host);
    let stopped = buffer_pair(net, [&mut reopened, &mut last], next, 5, &seen);
    stop(host);
    for callback in stopped {
        callback.await;
    }
    assert_eq!(
        check(&mut last, net, &seen, "stopped").err(),
        Some(CheckRefusal::NoReadyHost)
    );
    requests(pid, 2);
    requests(next, 6);
    assert_eq!(*seen.borrow(), ["replacement=2.0.1", "reopened=2.0.4"]);
    println!(
        "same-port replacement: A1=2 A2=6, discarded 3 success/error pairs, callbacks={:?}",
        seen.borrow()
    );
}

#[tokio::test]
#[ignore = "child of the isolated managed update tests"]
async fn managed_launch() {
    let Ok(case) = std::env::var("OC_TEST_UPDATE_CASE") else {
        return;
    };
    let (
        Source::Managed {
            connection,
            mut link,
        },
        Some(mut host),
    ) = crate::requested_source(&Arc::default()).expect("private managed launch")
    else {
        panic!("expected a real managed launch");
    };
    assert_eq!(
        link.check_for_updates(&connection.network, |_| panic!("starting"))
            .err(),
        Some(CheckRefusal::NoReadyHost)
    );
    let pid = ready(&host, 1);
    match case.as_str() {
        "retry" => {
            retry(&host, link, pid).await;
            stop(&mut host);
        }
        "stale" => stale(&mut host, link, pid, &connection.network).await,
        _ => panic!("unknown fixture case"),
    }
}
