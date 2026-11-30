"""Cut only the terminal WebSocket of a loopback fixture service."""

import http.client
from http.server import BaseHTTPRequestHandler
import json
import select
import socket
import threading
import time
import urllib.parse

from fault_proxy import FixtureProxyServer, HOP_BY_HOP, relay_response, retire_socket
from terminal_snapshot import TerminalSnapshot


class TerminalProxy:
    """Forward the fixture's traffic; track and gate only its terminal tunnels."""

    def __init__(self, upstream):
        target = urllib.parse.urlsplit(upstream)
        if (target.scheme != "http" or target.hostname != "127.0.0.1" or not target.port
                or target.path or target.query or target.fragment or target.username is not None):
            raise ValueError("the terminal proxy requires a loopback HTTP origin")
        self.host, self.port = target.hostname, target.port
        self.lock = threading.Lock()
        self.commands = []
        self.upgrades = []
        self.refused = 0
        self.refusing = False
        self.tunnels = {}
        self.snapshots = {}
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
    def url(self):
        return f"http://127.0.0.1:{self.server.server_port}"

    def terminal_commands(self, method=None, suffix=None):
        with self.lock:
            return [entry for entry in self.commands
                    if (method is None or entry["method"] == method) and (suffix is None or entry["path"].endswith(suffix))]

    def handle(self, handler):
        if not handler.path.startswith("/") or handler.path.startswith("//"):
            handler.send_error(400)
            return
        path = urllib.parse.urlsplit(handler.path).path
        if handler.headers.get("Upgrade", "").lower() == "websocket":
            self.tunnel(handler, path == "/api/terminal/ws")
            return
        length = int(handler.headers.get("Content-Length", 0))
        body = handler.rfile.read(length) if length else b""
        if path.startswith("/api/terminal/"):
            with self.lock:
                self.commands.append({"method": handler.command, "path": path, "time": time.monotonic(),
                                      "body": json.loads(body) if body else None})
        headers = {key: value for key, value in handler.headers.items() if key.lower() not in HOP_BY_HOP}
        try:
            with self.server.upstream(self.host, self.port, timeout=30) as upstream:
                connection = http.client.HTTPConnection(self.host, self.port)
                connection.sock = upstream
                connection.request(handler.command, handler.path, body=body, headers=headers)
                with connection.getresponse() as response:
                    relay_response(handler, response, self.stopped)
        except (OSError, http.client.HTTPException):
            handler.close_connection = True

    def reject(self, handler):
        handler.send_response(503)
        handler.send_header("Content-Length", "0")
        handler.send_header("Connection", "close")
        handler.end_headers()
        handler.close_connection = True
        with self.lock:
            self.refused += 1

    def tunnel(self, handler, terminal):
        if terminal:
            with self.lock:
                self.upgrades.append(time.monotonic())
                number = len(self.upgrades)
                refusing = self.refusing
            if refusing:
                self.reject(handler)
                return
        try:
            with self.server.upstream(self.host, self.port, timeout=10) as upstream:
                self.relay_tunnel(handler, upstream, number if terminal else None)
        except OSError:
            pass
        finally:
            handler.close_connection = True

    def relay_tunnel(self, handler, upstream, number):
        downstream = handler.connection
        pair = (upstream, downstream)
        observer = None
        if number is not None:
            with self.lock:
                refusing = self.refusing
                if not refusing:
                    self.tunnels[pair] = number
            if refusing:
                self.reject(handler)
                return
            key = handler.headers.get("Sec-WebSocket-Key")
            if key and key.isascii():
                observer = TerminalSnapshot(key)
        try:
            headers = "\r\n".join(f"{key}: {value}" for key, value in handler.headers.items() if key.lower() != "host")
            host = handler.headers.get("Host", f"{self.host}:{self.port}")
            upstream.sendall(f"GET {handler.path} HTTP/1.1\r\nHost: {host}\r\n{headers}\r\n\r\n".encode())
            while not self.stopped.is_set():
                try:
                    ready, _, _ = select.select([downstream, upstream], [], [], 0.1)
                except ValueError:
                    if upstream.fileno() == -1 or downstream.fileno() == -1:
                        return
                    raise
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    (downstream if source is upstream else upstream).sendall(data)
                    if source is upstream and observer is not None:
                        done, session = observer.feed(data)
                        if done:
                            observer = None
                            if session is not None:
                                with self.lock:
                                    self.snapshots[number] = session
        finally:
            with self.lock:
                self.tunnels.pop(pair, None)
                self.snapshots.pop(number, None)

    def sever(self, expected=None, session=None):
        """Cut tracked terminals and refuse retries until released."""
        with self.lock:
            if expected is not None and self._attachment(session) != expected:
                return 0
            self.refusing = True
            # Relay handlers unregister before releasing their sockets.
            # Keep that cleanup from racing the two halves of the cut.
            severed = 0
            for upstream, downstream in self.tunnels:
                upstream_closed = retire_socket(upstream)
                downstream_closed = retire_socket(downstream)
                severed += int(upstream_closed and downstream_closed)
            return severed

    def _attachment(self, session):
        if len(self.tunnels) == 1:
            number, = self.tunnels.values()
            if session is not None and self.snapshots.get(number) == session:
                return number
        return None

    def attachment(self, session):
        with self.lock:
            return self._attachment(session)

    def release(self):
        with self.lock:
            self.refusing = False

    def socket_state(self):
        # Include pending upgrades here so the held gate proves a full drain.
        with self.lock:
            return tuple(self.tunnels.values()), self.refused

    def open_terminal_sockets(self):
        return len(self.socket_state()[0])

    def stop(self):
        self.server.stop()
