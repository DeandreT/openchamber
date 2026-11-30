"""Loopback proxy that applies scenario fault rules between the native client
and its isolated server, the native half of the runner's `fault` step.

The approach of `workflow_proxy.py`, driven by `steps.fault_rule` rules: fail
a matched request with an HTTP status, drop its connection, or hold it until
released, either before the server receives it or after the server answered.
Unmatched requests and WebSocket upgrades pass through unchanged, with the
client's Host and Origin headers; streamed responses are relayed as they
arrive.
"""

from __future__ import annotations

from contextlib import contextmanager
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import select
import socket
import sys
import threading
import urllib.parse

import steps

HOP_BY_HOP = ("connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "proxy-connection", "te", "trailer")
MAX_BODY = 32 * 1024 * 1024
FAULT_BODY = json.dumps({"error": "parity fault"}).encode()


def shutdown_socket(connection):
    try:
        connection.shutdown(socket.SHUT_RDWR)
        return True
    except OSError:
        return False


def retire_socket(connection):
    shut_down = shutdown_socket(connection)
    # Windows shutdown alone can leave a concurrent recv blocked. Close the
    # owned descriptor even if a buffered reader still references the socket.
    descriptor = connection.detach()
    if descriptor == -1:
        return False
    socket.close(descriptor)
    return shut_down


class FixtureProxyServer(ThreadingHTTPServer):
    """Own both ends of every relay until the handlers and sockets close."""

    # ThreadingHTTPServer defaults to daemon handlers, which server_close skips.
    daemon_threads = False

    def __init__(self, handler):
        self.stopped = threading.Event()
        self.lock = threading.Lock()
        self.connections = set()
        super().__init__(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        try:
            self.thread.start()
        except BaseException:
            self.server_close()
            raise

    def own(self, connection):
        with self.lock:
            if self.stopped.is_set():
                return False
            self.connections.add(connection)
            return True

    def process_request(self, request, client_address):
        if self.own(request):
            super().process_request(request, client_address)
        else:
            self.shutdown_request(request)

    def shutdown_request(self, request):
        try:
            super().shutdown_request(request)
        finally:
            with self.lock:
                self.connections.discard(request)

    def handle_error(self, request, client_address):
        error = sys.exception()
        if isinstance(error, ConnectionError) or (self.stopped.is_set() and isinstance(error, OSError)):
            return
        super().handle_error(request, client_address)

    @contextmanager
    def upstream(self, host, port, timeout):
        # The dial is to numeric loopback. If stop wins during the bounded
        # dial, the new socket closes here before it can relay anything.
        with socket.create_connection((host, port), timeout=2) as connection:
            if not self.own(connection):
                raise ConnectionAbortedError("the fixture proxy stopped during connect")
            try:
                connection.settimeout(timeout)
                yield connection
            finally:
                with self.lock:
                    self.connections.remove(connection)

    def stop(self):
        with self.lock:
            self.stopped.set()
            connections = tuple(self.connections)
        for connection in connections:
            retire_socket(connection)
        self.shutdown()
        self.server_close()
        self.thread.join()


def respond(handler, response, data: bytes) -> None:
    handler.send_response(response.status)
    for key, value in response.getheaders():
        if key.lower() not in HOP_BY_HOP:
            handler.send_header(key, value)
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def relay_response(handler, response, stopped) -> None:
    """Forward finite bodies whole and stream other responses as they arrive."""
    if response.getheader("Content-Length") is not None or handler.command == "HEAD" or response.status in (204, 304):
        respond(handler, response, response.read())
        return
    handler.send_response(response.status)
    for key, value in response.getheaders():
        if key.lower() not in HOP_BY_HOP:
            handler.send_header(key, value)
    handler.send_header("Transfer-Encoding", "chunked")
    handler.end_headers()
    while not stopped.is_set():
        chunk = response.read1(65536)
        if not chunk:
            break
        handler.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
        handler.wfile.flush()
    if not stopped.is_set():
        handler.wfile.write(b"0\r\n\r\n")


class RuleFaultProxy:
    def __init__(self, upstream: str):
        target = urllib.parse.urlsplit(upstream)
        if target.scheme != "http" or target.hostname != "127.0.0.1" or not target.port or target.path:
            raise ValueError("the fault proxy requires a loopback HTTP origin")
        self.host, self.port = target.hostname, target.port
        self.lock = threading.Lock()
        self.rules: list[dict] = []
        self.hits: list[dict] = []
        self.releases: dict[str, threading.Event] = {}
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def do_GET(self):
                owner.handle(self)

            do_POST = do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = do_GET

        self.server = FixtureProxyServer(Handler)
        self.stopped = self.server.stopped

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    # --- rules -------------------------------------------------------------

    def add(self, rule: dict) -> None:
        with self.lock:
            if any(existing["id"] == rule["id"] for existing in self.rules):
                raise ValueError(f"fault {rule['id']} is already declared")
            self.rules.append({**rule, "remaining": rule["times"]})
            self.releases[rule["id"]] = threading.Event()

    def release(self, fault_id: str) -> None:
        with self.lock:
            if fault_id not in self.releases:
                raise LookupError(f"no fault {fault_id}")
            self.releases[fault_id].set()

    def hit_list(self) -> list[dict]:
        with self.lock:
            return [dict(hit) for hit in self.hits]

    def _claim(self, method: str, path: str) -> dict | None:
        """The first matching rule with hits left, counted as hit."""
        with self.lock:
            for rule in self.rules:
                if rule["remaining"] > 0 and steps.fault_matches(rule, method, path):
                    rule["remaining"] -= 1
                    self.hits.append({"id": rule["id"], "method": method, "path": urllib.parse.urlsplit(path).path,
                                      "when": rule["when"], "action": rule["action"]})
                    return rule
        return None

    # --- requests ----------------------------------------------------------

    def handle(self, handler: BaseHTTPRequestHandler) -> None:
        if not handler.path.startswith("/") or handler.path.startswith("//"):
            handler.send_error(400)
            return
        if handler.headers.get("Upgrade", "").lower() == "websocket":
            self.tunnel(handler)
            return
        length = int(handler.headers.get("Content-Length", 0) or 0)
        if not 0 <= length <= MAX_BODY:
            handler.send_error(413)
            return
        body = handler.rfile.read(length) if length else None
        rule = self._claim(handler.command, handler.path)
        if rule is not None and rule["when"] == "before":
            if rule["action"] == "hold":
                if not self._wait_release(rule) or self._client_gone(handler):
                    self._drop(handler)
                    return
            elif rule["action"] == "fail":
                self._fail(handler, rule["status"])
                return
            else:
                self._drop(handler)
                return
        headers = {key: value for key, value in handler.headers.items() if key.lower() not in HOP_BY_HOP}
        try:
            with self.server.upstream(self.host, self.port, timeout=60) as upstream:
                connection = http.client.HTTPConnection(self.host, self.port)
                connection.sock = upstream
                # The client's Host header stays: http.client adds none of its own.
                connection.request(handler.command, handler.path, body=body, headers=headers)
                with connection.getresponse() as response:
                    if rule is not None and rule["when"] == "after":
                        self._after(handler, response, rule)
                    else:
                        relay_response(handler, response, self.stopped)
        except (OSError, http.client.HTTPException):
            handler.close_connection = True

    def _after(self, handler, response, rule):
        data = response.read()
        if rule["action"] == "hold":
            if self._wait_release(rule) and not self._client_gone(handler):
                respond(handler, response, data)
                return
        elif rule["action"] == "fail":
            self._fail(handler, rule["status"], response.getheaders())
            return
        self._drop(handler)

    def _wait_release(self, rule: dict) -> bool:
        event = self.releases[rule["id"]]
        while not self.stopped.is_set():
            if event.wait(0.1):
                return True
        return False

    @staticmethod
    def _client_gone(handler) -> bool:
        """A held request the client already abandoned is not sent on."""
        readable, _, _ = select.select([handler.connection], [], [], 0)
        if not readable:
            return False
        try:
            return handler.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True

    @staticmethod
    def _drop(handler) -> None:
        handler.close_connection = True
        shutdown_socket(handler.connection)

    @staticmethod
    def _fail(handler, status: int, upstream_headers=()) -> None:
        handler.send_response(status)
        for key, value in upstream_headers:
            if key.lower() not in HOP_BY_HOP and key.lower() not in ("content-type", "content-encoding"):
                handler.send_header(key, value)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(FAULT_BODY)))
        handler.end_headers()
        handler.wfile.write(FAULT_BODY)

    def tunnel(self, handler) -> None:
        try:
            with self.server.upstream(self.host, self.port, timeout=10) as upstream:
                headers = "".join(f"{key}: {value}\r\n" for key, value in handler.headers.items())
                upstream.sendall(f"GET {handler.path} HTTP/1.1\r\n{headers}\r\n".encode())
                while not self.stopped.is_set():
                    ready, _, _ = select.select([handler.connection, upstream], [], [], 0.1)
                    for source in ready:
                        data = source.recv(65536)
                        if not data:
                            return
                        (handler.connection if source is upstream else upstream).sendall(data)
        except OSError:
            pass
        except ValueError:
            # select() can see a descriptor already retired by stop().
            if not self.stopped.is_set():
                raise
        finally:
            handler.close_connection = True

    def stop(self) -> None:
        self.server.stop()
