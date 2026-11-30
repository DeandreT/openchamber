from contextlib import ExitStack
import http.client
import socket
import threading
import unittest
from unittest.mock import patch

from fault_proxy import RuleFaultProxy
from terminal_proxy import TerminalProxy
from terminal_tabs import eventually


class ProxyShutdownTest(unittest.TestCase):
    def setup_proxy(self, cleanup, factory):
        server = cleanup.enter_context(socket.socket())
        server.bind(("127.0.0.1", 0))
        server.listen(2)
        server.settimeout(3)
        proxy = factory(f"http://127.0.0.1:{server.getsockname()[1]}")
        cleanup.callback(proxy.stop)
        return server, proxy

    def assert_peer_closed(self, connection):
        try:
            self.assertEqual(connection.recv(4096), b"")
        except ConnectionResetError:
            pass

    def test_stop_unblocks_idle_read_and_joins_both_relay_handlers(self):
        for factory in (TerminalProxy, RuleFaultProxy):
            with self.subTest(proxy=factory), ExitStack() as cleanup:
                server, proxy = self.setup_proxy(cleanup, factory)
                request = http.client.HTTPConnection("127.0.0.1", proxy.server.server_port, timeout=3)
                cleanup.callback(request.close)
                entered = threading.Event()
                exited = threading.Event()
                reader = http.client.HTTPResponse.read1
                handlers = []

                def read1(response, amount):
                    if not handlers:
                        handlers.append(threading.current_thread())
                        return reader(response, amount)
                    entered.set()
                    try:
                        return reader(response, amount)
                    finally:
                        exited.set()

                cleanup.enter_context(patch.object(http.client.HTTPResponse, "read1", read1))
                request.request("GET", "/api/global/event")
                upstream = cleanup.enter_context(server.accept()[0])
                upstream.settimeout(3)
                self.assertIn(b"GET /api/global/event", upstream.recv(4096))
                upstream.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream\r\n"
                                 b"Connection: close\r\n\r\n2\r\nhi\r\n")
                feed = cleanup.enter_context(request.getresponse())
                self.assertEqual(feed.read(2), b"hi")
                self.assertTrue(entered.wait(3))
                if factory is TerminalProxy:
                    terminal = cleanup.enter_context(socket.create_connection(("127.0.0.1", proxy.server.server_port), timeout=3))
                    terminal.sendall(b"GET /api/terminal/ws HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                                     b"Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
                    terminal_upstream = cleanup.enter_context(server.accept()[0])
                    terminal_upstream.settimeout(3)
                    self.assertIn(b"GET /api/terminal/ws", terminal_upstream.recv(4096))
                    self.assertEqual(proxy.sever(), 1)
                    eventually(proxy.open_terminal_sockets, lambda count: count == 0, "terminal was not cut", 3)
                    self.assert_peer_closed(terminal)
                    self.assert_peer_closed(terminal_upstream)
                self.assertFalse(exited.is_set())
                proxy.stop()
                self.assertTrue(exited.is_set())
                self.assertFalse(handlers[0].is_alive())
                self.assertFalse(proxy.server.connections)
                self.assert_peer_closed(upstream)
                with self.assertRaises(http.client.IncompleteRead):
                    feed.read()

    def test_dial_that_finishes_during_stop_is_closed_before_forwarding(self):
        with ExitStack() as cleanup:
            server, proxy = self.setup_proxy(cleanup, TerminalProxy)
            dialed = threading.Event()
            release = threading.Event()
            finished = threading.Event()
            connect = socket.create_connection

            def delay_registration(address, **kwargs):
                peer = connect(address, **kwargs)
                dialed.set()
                release.wait(5)
                return peer

            client = cleanup.enter_context(connect(("127.0.0.1", proxy.server.server_port), timeout=3))
            partial = cleanup.enter_context(connect(("127.0.0.1", proxy.server.server_port), timeout=3))
            partial.sendall(b"GET /")
            cleanup.enter_context(patch("fault_proxy.socket.create_connection", delay_registration))
            cleanup.callback(release.set)
            client.sendall(b"GET /api/global/event HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            self.assertTrue(dialed.wait(3))
            upstream = cleanup.enter_context(server.accept()[0])
            upstream.settimeout(3)

            def stop():
                proxy.stop()
                finished.set()

            stopping = threading.Thread(target=stop)
            stopping.start()
            try:
                self.assertTrue(proxy.server.stopped.wait(3))
                self.assertFalse(finished.is_set())
            finally:
                release.set()
                stopping.join(4)
            self.assertTrue(finished.is_set())
            self.assertFalse(proxy.server.connections)
            for peer in (upstream, partial, client):
                self.assert_peer_closed(peer)
