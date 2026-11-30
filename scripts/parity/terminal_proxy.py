"""Cut only the terminal WebSocket of a loopback fixture service."""

import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import select
import socket
import threading
import time
import urllib.parse

from fault_proxy import HOP_BY_HOP, relay_response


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
        self.stopped = threading.Event()
        self.tunnels = {}
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def do_GET(self):
                owner.handle(self)

            do_POST = do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = do_GET

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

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
        connection = http.client.HTTPConnection(self.host, self.port, timeout=30)
        try:
            connection.request(handler.command, handler.path, body=body, headers=headers)
            relay_response(handler, connection.getresponse(), self.stopped)
        except (OSError, http.client.HTTPException):
            handler.close_connection = True
        finally:
            connection.close()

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
        upstream = socket.create_connection((self.host, self.port), timeout=10)
        pair = (upstream, handler.connection)
        try:
            if terminal:
                with self.lock:
                    refusing = self.refusing
                    if not refusing:
                        self.tunnels[pair] = number
                if refusing:
                    self.reject(handler)
                    return
            headers = "\r\n".join(f"{key}: {value}" for key, value in handler.headers.items() if key.lower() != "host")
            host = handler.headers.get("Host", f"{self.host}:{self.port}")
            upstream.sendall(f"GET {handler.path} HTTP/1.1\r\nHost: {host}\r\n{headers}\r\n\r\n".encode())
            while not self.stopped.is_set():
                ready, _, _ = select.select([handler.connection, upstream], [], [], 0.1)
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    (handler.connection if source is upstream else upstream).sendall(data)
        except OSError:
            pass
        finally:
            with self.lock:
                self.tunnels.pop(pair, None)
            upstream.close()
            handler.close_connection = True

    def sever(self, expected=None):
        """Cut tracked terminals and refuse retries until released."""
        with self.lock:
            if expected is not None and tuple(self.tunnels.values()) != (expected,):
                return 0
            self.refusing = True
            pairs = list(self.tunnels)
        severed = 0
        for pair in pairs:
            closed = True
            for connection in pair:
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    closed = False
            severed += int(closed)
        return severed

    def release(self):
        with self.lock:
            self.refusing = False

    def socket_state(self):
        with self.lock:
            return tuple(self.tunnels.values()), self.refused

    def open_terminal_sockets(self):
        return len(self.socket_state()[0])

    def stop(self):
        self.stopped.set()
        self.sever()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
