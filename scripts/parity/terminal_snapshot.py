"""Recognize the first v3 terminal snapshot in the fixture's server stream."""

from base64 import b64encode
from hashlib import sha1
import json


class TerminalSnapshot:
    """Keep only the ID from the first snapshot on a successful upgrade."""

    def __init__(self, key):
        guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        self.accept = b64encode(sha1((key + guid).encode("ascii")).digest())
        self.pending = bytearray()
        self.upgraded = False

    def feed(self, data):
        """Return (done, session). An unsupported stream cannot prove attachment."""
        self.pending.extend(data)
        if not self.upgraded:
            end = self.pending.find(b"\r\n\r\n")
            if end < 0:
                return len(self.pending) > 16 * 1024, None
            status, *lines = bytes(self.pending[:end]).split(b"\r\n")
            headers = {name.lower(): value.strip() for name, sep, value in (line.partition(b":") for line in lines) if sep}
            connection = headers.get(b"connection", b"").lower().split(b",")
            if (end > 16 * 1024 or status.split()[:2] != [b"HTTP/1.1", b"101"]
                    or headers.get(b"upgrade", b"").lower() != b"websocket"
                    or b"upgrade" not in map(bytes.strip, connection)
                    or headers.get(b"sec-websocket-accept") != self.accept
                    or headers.get(b"sec-websocket-extensions")):
                return True, None
            del self.pending[:end + 4]
            self.upgraded = True
        while len(self.pending) >= 2:
            kind, size = self.pending[:2]
            # The stock server sends unmasked, uncompressed, complete messages.
            if kind not in (0x82, 0x88, 0x89, 0x8a) or size & 0x80:
                return True, None
            header = {126: 4, 127: 10}.get(size, 2)
            if len(self.pending) < header:
                break
            if header > 2:
                size = int.from_bytes(self.pending[2:header], "big")
            if size > 4 * 1024 * 1024:
                return True, None
            end = header + size
            if len(self.pending) < end:
                break
            if kind == 0x82 and self.pending[header:header + 1] == b"\x01":
                try:
                    message = json.loads(self.pending[header + 1:end])
                except (ValueError, RecursionError):
                    return True, None
                if isinstance(message, dict) and message.get("t") == "snapshot":
                    session = message.get("s")
                    if message.get("v") == 3 and isinstance(session, str) and session:
                        return True, session
                    return True, None
            del self.pending[:end]
        return False, None
